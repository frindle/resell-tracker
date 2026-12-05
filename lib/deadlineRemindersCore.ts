import { riskPushLinesFitting, type CommitmentRisk } from './commitmentExpiryRisk.ts';

// The daily deadline digest with every outside call (database, settings, Pushover, clock) passed in, so the unit tests
// drive the real logic. lib/deadlineReminders.ts wires the real ones.
//
// Orders approaching (or past) their group delivery deadline that still have no tracking, stale returns, and open
// commitments that will miss their group deadline.
// "Still needs to ship" = has a deadline, no tracking yet, not paid, not lost. Near = due within NEAR_DAYS.

export const NEAR_DAYS = 3;
export const PUSHOVER_MAX_MESSAGE = 1024;
export const STALE_RETURN_DAYS = 14; // return shipped this long ago with no refund -> nag

export function localDateStr(d: Date = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export type DeadlineOrder = { userId: number | null; itemDescription: string | null; orderNumber: string | null; deliveryDeadline: Date | null; platform: string };
export type StaleReturn = { userId: number | null; itemDescription: string | null; orderNumber: string | null; platform: string; openedAt: Date | null };

export interface DeadlineDeps {
  /** Orders with a delivery deadline and no tracking. Throws when the query fails. */
  loadOrders: () => Promise<DeadlineOrder[]>;
  /** Returns opened before `olderThan` that never reached a terminal state. Throws when the query fails. */
  loadStaleReturns: (olderThan: Date) => Promise<StaleReturn[]>;
  loadUserIds: () => Promise<number[]>;
  loadRisks: (userId: number, now: Date) => Promise<CommitmentRisk[]>;
  getSetting: (userId: number | null, key: string) => Promise<{ value: string } | null | undefined>;
  upsertSetting: (userId: number | null, key: string, value: string) => Promise<unknown>;
  send: (userKey: string, appToken: string, message: string, title?: string) => Promise<unknown>;
  now: () => number;
}

export async function runDeadlineCheckWith(deps: DeadlineDeps): Promise<void> {
  let orders: DeadlineOrder[];
  try {
    orders = await deps.loadOrders();
  } catch (e) {
    console.error('[deadline-reminder] query failed:', e);
    return;
  }

  // Returns opened long ago that never reached a terminal state: money in limbo.
  let staleReturns: StaleReturn[] = [];
  try {
    staleReturns = await deps.loadStaleReturns(new Date(deps.now() - STALE_RETURN_DAYS * 24 * 60 * 60 * 1000));
  } catch (e) {
    console.error('[deadline-reminder] stale-return query failed:', e);
  }

  const now = deps.now();
  const nearCutoff = now + NEAR_DAYS * 24 * 60 * 60 * 1000;
  const actionable = orders.filter(o => {
    const t = o.deliveryDeadline!.getTime();
    return t <= nearCutoff; // includes overdue
  });
  // Open commitments and reservations that will miss their group deadline, per user.
  const riskByUser = new Map<number | null, CommitmentRisk[]>();
  let riskUserIds: number[] = [];
  try {
    riskUserIds = await deps.loadUserIds();
  } catch (e) {
    console.error('[deadline-reminder] commitment risk query failed:', e);
  }
  for (const id of riskUserIds) {
    try {
      const risks = await deps.loadRisks(id, new Date(now));
      if (risks.length) riskByUser.set(id, risks);
    } catch (e) {
      console.error('[deadline-reminder] commitment risk query failed:', e instanceof Error ? e.constructor.name : typeof e);
    }
  }
  if (actionable.length === 0 && staleReturns.length === 0 && riskByUser.size === 0) return;

  // One digest per user per local day.
  const byUser = new Map<number | null, typeof actionable>();
  for (const o of actionable) {
    (byUser.get(o.userId) ?? byUser.set(o.userId, []).get(o.userId)!).push(o);
  }
  const staleByUser = new Map<number | null, typeof staleReturns>();
  for (const o of staleReturns) {
    (staleByUser.get(o.userId) ?? staleByUser.set(o.userId, []).get(o.userId)!).push(o);
  }

  const today = localDateStr(new Date(now));
  const userIds = new Set([...byUser.keys(), ...staleByUser.keys(), ...riskByUser.keys()]);
  for (const userId of userIds) {
    const list = byUser.get(userId) ?? [];
    const stale = staleByUser.get(userId) ?? [];
    const atRisk = riskByUser.get(userId) ?? [];
    try {
      const lastSent = await deps.getSetting(userId, 'deadline_reminder_sent_on');
      if (lastSent?.value === today) continue;

      const userKey = await deps.getSetting(userId, 'pushover_user_key');
      const appToken = await deps.getSetting(userId, 'pushover_app_token');
      if (!userKey?.value || !appToken?.value) continue;

      const overdue = list.filter(o => o.deliveryDeadline!.getTime() < now);
      const near = list.filter(o => o.deliveryDeadline!.getTime() >= now);
      const lines: string[] = [];
      for (const o of overdue.slice(0, 5)) {
        lines.push(`OVERDUE: ${(o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60)} (was due ${localDateStr(o.deliveryDeadline!)})`);
      }
      for (const o of near.slice(0, 5)) {
        lines.push(`Due ${localDateStr(o.deliveryDeadline!)}: ${(o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60)}`);
      }
      const more = list.length - Math.min(overdue.length, 5) - Math.min(near.length, 5);
      if (more > 0) lines.push(`…and ${more} more`);
      for (const o of stale.slice(0, 5)) {
        const days = o.openedAt ? Math.floor((now - o.openedAt.getTime()) / (24 * 60 * 60 * 1000)) : STALE_RETURN_DAYS;
        lines.push(`NO REFUND YET: ${(o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60)} (return opened ${days}d ago)`);
      }
      if (stale.length > 5) lines.push(`…and ${stale.length - 5} more stale returns`);

      // Pushover rejects messages over 1024 characters, and a failed send loses the order alerts too: the order lines
      // above go first, risk lines only while they fit.
      lines.push(...riskPushLinesFitting(atRisk, 5, PUSHOVER_MAX_MESSAGE, lines.join('\n').length));

      const titleParts: string[] = [];
      if (overdue.length) titleParts.push(`${overdue.length} overdue`);
      if (near.length) titleParts.push(`${near.length} due within ${NEAR_DAYS}d`);
      if (stale.length) titleParts.push(`${stale.length} refund(s) missing`);
      if (atRisk.length) titleParts.push(`${atRisk.length} commitment(s) at risk`);
      await deps.send(
        userKey.value,
        appToken.value,
        lines.join('\n').slice(0, PUSHOVER_MAX_MESSAGE),
        `Resell Tracker — ${titleParts.join(', ')}`,
      );
      await deps.upsertSetting(userId, 'deadline_reminder_sent_on', today);
      console.log(`[deadline-reminder] sent digest to user ${userId}: ${overdue.length} overdue, ${near.length} near, ${stale.length} stale returns`);
    } catch (e) {
      console.error('[deadline-reminder] user %s failed:', String(userId), e);
    }
  }
}
