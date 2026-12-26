import { deadlinePassed, deadlineDaysLeft, deadlineToday, deadlineDayStr, deadlineLine } from './deliveryDeadline.ts';
import { riskPushLine, type CommitmentRisk } from './commitmentExpiryRisk.ts';

// The daily deadline digest with every outside call (database, settings, Pushover, clock) passed in, so the unit tests
// drive the real logic. lib/deadlineReminders.ts wires the real ones.
//
// Orders approaching (or past) their group delivery deadline that still have no tracking, stale returns, and open
// commitments that will miss their group deadline.
// "Still needs to ship" = has a deadline, no tracking yet, not paid, not lost. Near = due within NEAR_DAYS.

export const NEAR_DAYS = 3;
export const PUSHOVER_MAX_MESSAGE = 1024;
export const STALE_RETURN_DAYS = 14; // return shipped this long ago with no refund -> nag

/** A line of the digest and how many items it stands for ("…and 3 more" stands for 3). */
export type DigestItem = { text: string; weight: number };

/**
 * Whole lines only, never cut mid-line, in the order given, within `budget` characters. When anything is dropped
 * (`extraDropped` counts items the caller already left out) the message ends with "+N more", N the items not shown.
 * If `atRisk` risk items exist and none of them fits, the last order lines give way to `riskSummary`, so the title's
 * "at risk" claim is always visible in the body.
 */
export function fitDigestLines(items: readonly DigestItem[], budget: number, extraDropped = 0, riskSummary: string | null = null, riskFrom = items.length): string {
  const total = items.reduce((s, i) => s + i.weight, 0) + extraDropped;
  const tail = (n: number) => `+${n} more`;
  const render = (kept: readonly string[], shown: number, summary: string | null) => {
    const lines = summary ? [...kept, summary] : [...kept];
    const n = total - shown;
    if (n > 0) lines.push(tail(n));
    return lines.join('\n');
  };
  const kept: string[] = []; let shown = 0; let riskShown = 0;
  for (let i = 0; i < items.length; i++) {
    const next = [...kept, items[i].text];
    const left = total - shown - items[i].weight;
    if ([...next, ...(left > 0 ? [tail(left)] : [])].join('\n').length > budget) break;
    kept.push(items[i].text); shown += items[i].weight; if (i >= riskFrom) riskShown++;
  }
  if (riskSummary && riskFrom < items.length && riskShown === 0) {
    // Make room for the summary by dropping the last kept line(s).
    const w = items.slice(0, kept.length).map(i => i.weight);
    while (kept.length && render(kept, shown, riskSummary).length > budget) { kept.pop(); shown -= w[kept.length]; }
    return render(kept, shown, riskSummary);
  }
  return render(kept, shown, null);
}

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

/** Resolves to what could not be read, or null when the whole check ran (lib/alertHealth.ts shows it). */
export async function runDeadlineCheckWith(deps: DeadlineDeps): Promise<string | null> {
  let problem: string | null = null;
  let orders: DeadlineOrder[];
  try {
    orders = await deps.loadOrders();
  } catch (e) {
    console.error('[deadline-reminder] query failed:', e);
    return 'could not read the orders';
  }

  // Returns opened long ago that never reached a terminal state: money in limbo.
  let staleReturns: StaleReturn[] = [];
  try {
    staleReturns = await deps.loadStaleReturns(new Date(deps.now() - STALE_RETURN_DAYS * 24 * 60 * 60 * 1000));
  } catch (e) {
    console.error('[deadline-reminder] stale-return query failed:', e);
    problem = 'could not read the returns';
  }

  const now = deps.now();
  // Calendar days in the group's zone (lib/deliveryDeadline.ts): due within NEAR_DAYS, which includes overdue.
  const actionable = orders.filter(o => (deadlineDaysLeft(o.deliveryDeadline!, now) ?? Infinity) <= NEAR_DAYS);
  // Open commitments and reservations that will miss their group deadline, per user.
  const riskByUser = new Map<number | null, CommitmentRisk[]>();
  let riskUserIds: number[] = [];
  try {
    riskUserIds = await deps.loadUserIds();
  } catch (e) {
    console.error('[deadline-reminder] commitment risk query failed:', e);
    problem = 'could not read the commitments';
  }
  for (const id of riskUserIds) {
    try {
      const risks = await deps.loadRisks(id, new Date(now));
      if (risks.length) riskByUser.set(id, risks);
    } catch (e) {
      console.error('[deadline-reminder] commitment risk query failed:', e instanceof Error ? e.constructor.name : typeof e);
      problem = 'could not read the commitments';
    }
  }
  if (actionable.length === 0 && staleReturns.length === 0 && riskByUser.size === 0) return problem;

  // One digest per user per local day.
  const byUser = new Map<number | null, typeof actionable>();
  for (const o of actionable) {
    (byUser.get(o.userId) ?? byUser.set(o.userId, []).get(o.userId)!).push(o);
  }
  const staleByUser = new Map<number | null, typeof staleReturns>();
  for (const o of staleReturns) {
    (staleByUser.get(o.userId) ?? staleByUser.set(o.userId, []).get(o.userId)!).push(o);
  }

  const today = deadlineDayStr(deadlineToday(now));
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

      // A deadline day runs to its end in the group's zone: overdue only once the whole day has passed.
      const overdue = list.filter(o => deadlinePassed(o.deliveryDeadline!, now));
      const near = list.filter(o => !deadlinePassed(o.deliveryDeadline!, now));
      const items: DigestItem[] = [];
      const add = (text: string, weight = 1) => items.push({ text, weight });
      for (const o of overdue.slice(0, 5)) {
        add(deadlineLine((o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60), o.deliveryDeadline!, true));
      }
      for (const o of near.slice(0, 5)) {
        add(deadlineLine((o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60), o.deliveryDeadline!, false));
      }
      const more = list.length - Math.min(overdue.length, 5) - Math.min(near.length, 5);
      if (more > 0) add(`…and ${more} more`, more);
      for (const o of stale.slice(0, 5)) {
        const days = o.openedAt ? Math.floor((now - o.openedAt.getTime()) / (24 * 60 * 60 * 1000)) : STALE_RETURN_DAYS;
        add(`NO REFUND YET: ${(o.itemDescription ?? o.orderNumber ?? o.platform).slice(0, 60)} (return opened ${days}d ago)`);
      }
      if (stale.length > 5) add(`…and ${stale.length - 5} more stale returns`, stale.length - 5);

      // Pushover rejects messages over 1024 characters, and a failed send loses the order alerts too. Whole lines only:
      // order lines first, then risk lines while they fit, then "+N more". The title says "at risk" only because the
      // body always shows a risk line or the risk summary line.
      const riskFrom = items.length;
      for (const r of atRisk.slice(0, 5)) add(riskPushLine(r));
      const body = fitDigestLines(items, PUSHOVER_MAX_MESSAGE, Math.max(0, atRisk.length - 5), atRisk.length ? `${atRisk.length} commitment(s) at risk` : null, riskFrom);

      const titleParts: string[] = [];
      if (overdue.length) titleParts.push(`${overdue.length} overdue`);
      if (near.length) titleParts.push(`${near.length} due within ${NEAR_DAYS}d`);
      if (stale.length) titleParts.push(`${stale.length} refund(s) missing`);
      if (atRisk.length) titleParts.push(`${atRisk.length} commitment(s) at risk`);
      await deps.send(
        userKey.value,
        appToken.value,
        body,
        `Resell Tracker — ${titleParts.join(', ')}`,
      );
      await deps.upsertSetting(userId, 'deadline_reminder_sent_on', today);
      console.log(`[deadline-reminder] sent digest to user ${userId}: ${overdue.length} overdue, ${near.length} near, ${stale.length} stale returns`);
    } catch (e) {
      console.error('[deadline-reminder] user %s failed:', String(userId), e);
    }
  }
  return problem;
}
