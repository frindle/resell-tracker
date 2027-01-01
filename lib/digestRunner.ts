import { prisma, getSetting, upsertSetting } from './db';
import { buildDigestLines, daysToPost, dayWindow, postDigestLines, ALERT_PREFIX, type DigestCounts } from './digestLines';
import { sendPushover } from './pushover';
import { digestSetup, pushoverSetup, recordChannel, recordCheck } from './alertHealth';
import { moneyFallback, moneyFallbackSent } from './moneyAlerts';
import { inSendHours } from './moneyAlertPlan.ts';
import { fitDigestLines, PUSHOVER_MAX_MESSAGE } from './deadlineRemindersCore.ts';
import { la } from './laDay.ts';
import { GROUP_ORDER_WHERE, resetRanges, type ResetItem, type ResetOrder } from './resetLines.ts';
import { watchLines, parseWatchState } from './bgPayoutWatch.ts';
import { gated } from './primaryFlag.ts';
import { classifyActionOrders, ACTION_WINDOW_DAYS, type ActionGroups, type ActionOrder, type ActionDelivery } from './orderActions.ts';
import { auditCountsFor } from './books/bank/auditLoad.ts';
import { loadOpenOrderShortfalls } from './books/bank/payouts.ts';
import { loadDeliveryVsReceived } from './deliveryVsReceivedDb';
import { OPEN_RETURN_STATUSES } from './returnStatus.ts';
import { stillOwesShipmentWhere, overdueCutoff } from './deliveryDeadline.ts';
import { getOwnerUserId } from './owner.ts';
import { mineUserWhere, mineAnd } from './digestScope.ts';
import { loadCommitmentRisks } from './commitmentExpiryRiskDb.ts';
import { loadTimeSensitive } from './timeSensitiveDb';
import { openCardIssues } from './cardcenterIssue.ts';
import { budgetOverCount } from './budget/alertsRun.ts';
import { cardsNewlyOver } from './cardSpendDb.ts';

// Hourly: posts count-only lines for the homelab digest email's "Resell"
// section (see lib/digestLines.ts). Does nothing unless DIGEST_QUEUE_URL and
// DIGEST_QUEUE_TOKEN are both set; Settings and the banner say so (lib/alertHealth.ts). The digest is the owner's view (getOwnerUserId
// / lib/digestScope.ts): their rows plus untagged (null-user) rows, never another
// household member's. Infra-wide counts with no user (inbox triage) stay global.

const TICK_MS = 60 * 60 * 1000;

// "Waiting on tracking" uses the same rule as the deadline Pushover
// (lib/deadlineReminders.ts), minus cancelled orders.
const waitingToShip = {
  ...stillOwesShipmentWhere(),
  deliveryDeadline: { not: null },
  OR: [{ trackingNumbers: null }, { trackingNumbers: '' }],
};

// Orders whose purchase limit resets on the day after `day` (see lib/resetLines.ts). Amazon and Walmart count
// from the order time, Costco from the eGift email's delivery time. Per-item titles come from the Amazon
// package captures when they have them.
export async function resetOrdersFor(day: string, ownerId: number | null): Promise<ResetOrder[]> {
  const r = resetRanges(day);
  const rows = await prisma.order.findMany({
    where: mineAnd(ownerId, {
      cancelled: false,
      AND: [GROUP_ORDER_WHERE],
      OR: [
        { platform: 'Amazon', orderedAt: { gte: r.Amazon.from, lt: r.Amazon.to } },
        { platform: 'Walmart', orderedAt: { gte: r.Walmart.from, lt: r.Walmart.to } },
        { platform: 'Costco', egiftDeliveredAt: { gte: r.Costco.from, lt: r.Costco.to } },
      ],
    }),
    select: {
      platform: true, itemDescription: true, cancelled: true, orderedAt: true, egiftDeliveredAt: true,
      packages: { where: { itemsKnown: true }, select: { itemsJson: true } },
    },
  });
  return rows.map(o => {
    const items: ResetItem[] = [];
    for (const p of o.packages) {
      try {
        const list = JSON.parse(p.itemsJson);
        if (Array.isArray(list)) for (const i of list) if (i && typeof i.title === 'string' && Number(i.quantity) > 0) items.push({ title: i.title, quantity: Number(i.quantity), qtyAssumed: !!i.qtyAssumed });
      } catch { /* a bad capture: the description is used */ }
    }
    return { platform: o.platform, itemDescription: o.itemDescription, cancelled: o.cancelled, orderedAt: o.orderedAt, egiftDeliveredAt: o.egiftDeliveredAt, ...(items.length ? { items } : {}) };
  });
}

const STALE_RETURN_DAYS = 14; // as lib/deadlineReminders.ts

// Orders that need a person (lib/orderActions.ts), scoped to the owner. Reads only.
export async function actionGroupsFor(now: Date, ownerId: number | null): Promise<ActionGroups> {
  const since = new Date(now.getTime() - ACTION_WINDOW_DAYS * 86400000);
  const staleBefore = new Date(now.getTime() - STALE_RETURN_DAYS * 86400000);
  // Per order, across all its deposits, and only once 2 business days have passed since the group paid.
  const shortfalls = await loadOpenOrderShortfalls(undefined, now);
  const rows = await prisma.order.findMany({
    where: mineAnd(ownerId, { cancelled: false, ignoredByRule: false, paidBy: null, blockedAddressPattern: null, OR: [{ orderDate: { gte: since } }, { id: { in: [...shortfalls.keys()] } }] }),
    select: {
      id: true, userId: true, orderNumber: true, platform: true, buyerId: true, orderDate: true, cost: true, salePrice: true, salePriceSynced: true,
      bgExpectedPayout: true, bgPaidAmount: true, bgClaimPaidAmount: true, bgShortPaid: true, bgPaidAt: true, bgCredited: true, bfmrStatus: true, buyerMismatch: true, overdueAt: true,
      lost: true, locked: true, cancelled: true, trackingNumbers: true, trackingSubmittedToBg: true, blockedAddressPattern: true,
      belowCostAlert: true, bfmrRejectedItems: true, bfmrReceived: true,
      buyer: { select: { name: true } },
      returns: { where: { status: { in: [...OPEN_RETURN_STATUSES] }, requestedAt: { lt: staleBefore } }, select: { id: true } },
    },
  });
  // BgReturnTask has an orderId but no relation to Order, so the open damaged tasks are loaded on their own.
  // They are few, so all are loaded rather than passing every order id.
  const damagedRows = await prisma.bgReturnTask.findMany({
    where: { damaged: true, voided: false, status: { in: ['TICKET', 'READY', 'LABEL'] }, orderId: { not: null } },
    select: { orderId: true },
  });
  const damagedOpen = new Set<number>();
  for (const d of damagedRows) if (d.orderId != null) damagedOpen.add(d.orderId);
  const byUser = new Map<number | null, typeof rows>();
  for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
  const delivery = new Map<number, ActionDelivery>();
  for (const [uid, list] of byUser) {
    // Only orders that could be flagged for delivery need the carrier lookup.
    const need = list.filter(o => o.trackingNumbers && !o.salePriceSynced && !o.lost);
    const dv = await loadDeliveryVsReceived(uid, need.map(o => ({ id: o.id, trackingNumbers: o.trackingNumbers, orderDate: o.orderDate, bfmrReceived: o.bfmrReceived, bfmrStatus: o.bfmrStatus, bgCredited: o.bgCredited, bgPaidAt: o.bgPaidAt, bgPaidAmount: o.bgPaidAmount, buyer: o.buyer }))).catch(() => new Map());
    for (const [id, v] of dv) delivery.set(id, { state: v.delivered.state, daysSinceDelivered: v.daysSinceDelivered, lateReceipt: v.lateReceipt });
  }
  const orders: ActionOrder[] = rows.map(o => ({
    id: o.id, orderNumber: o.orderNumber, platform: o.platform, buyerId: o.buyerId, buyerName: o.buyer?.name ?? null, orderDate: o.orderDate,
    cost: o.cost, salePrice: o.salePrice, salePriceSynced: o.salePriceSynced, bgExpectedPayout: o.bgExpectedPayout, bgPaidAmount: o.bgPaidAmount, bgClaimPaidAmount: o.bgClaimPaidAmount,
    bgShortPaid: o.bgShortPaid, bgPaidAt: o.bgPaidAt, bgCredited: o.bgCredited, bfmrStatus: o.bfmrStatus, buyerMismatch: o.buyerMismatch, overdueAt: o.overdueAt,
    lost: o.lost, locked: o.locked, cancelled: o.cancelled, trackingNumbers: o.trackingNumbers, trackingSubmittedToBg: o.trackingSubmittedToBg,
    blockedAddressPattern: o.blockedAddressPattern, belowCostAlert: o.belowCostAlert, bfmrRejectedItems: o.bfmrRejectedItems,
    staleOpenReturn: o.returns.length > 0, delivery: delivery.get(o.id) ?? null,
    bgDamagedOpen: damagedOpen.has(o.id),
  }));
  return classifyActionOrders(orders, shortfalls, now);
}

export async function countsFor(start: Date, end: Date, now: Date, ownerId: number | null): Promise<DigestCounts> {
  const inDay = { gte: start, lt: end };
  const [byPlatform, addedWithoutCard, syncs, cardsSubmitted, waiting, pastShipBy, unseenErrors, autoHandled, reviewLeft] = await Promise.all([
    prisma.order.groupBy({ by: ['platform'], where: { ...mineUserWhere(ownerId), createdAt: inDay, cancelled: false }, _count: { _all: true } }),
    prisma.order.count({ where: { ...mineUserWhere(ownerId), createdAt: inDay, cancelled: false, cardId: null } }),
    prisma.syncEvent.aggregate({ where: { ...mineUserWhere(ownerId), createdAt: inDay }, _count: { _all: true }, _sum: { imported: true, updated: true } }),
    prisma.giftCard.count({ where: { ...(ownerId == null ? {} : { order: mineUserWhere(ownerId) }), ccSubmittedAt: inDay } }),
    prisma.order.count({ where: mineAnd(ownerId, waitingToShip) }),
    prisma.order.count({ where: mineAnd(ownerId, { ...waitingToShip, deliveryDeadline: { lt: overdueCutoff(now) } }) }),
    prisma.apiError.count({ where: { ...mineUserWhere(ownerId), seen: false } }),
    // Inbox triage decides most mail by itself: what it dismissed or queued for a parser in the day, and how many review
    // rows are still undecided. It has no user (the shared mailbox), so these counts stay household-wide.
    prisma.inboxTriage.groupBy({ by: ['decision'], where: { decidedBy: 'auto', decidedAt: inDay }, _count: { _all: true } }),
    prisma.inboxTriage.count({ where: { status: 'done', decision: null, recommend: 'review' } }),
  ]);
  const handled = (d: string[]) => autoHandled.filter(t => t.decision != null && d.includes(t.decision)).reduce((s, t) => s + t._count._all, 0);
  const dismissed = handled(['dismissed', 'ignored']);
  const queued = handled(['needs_parser']);
  return {
    ordersAdded: Object.fromEntries(byPlatform.map(r => [r.platform, r._count._all])),
    addedWithoutCard,
    syncRuns: syncs._count._all,
    syncOrdersChanged: (syncs._sum.imported ?? 0) + (syncs._sum.updated ?? 0),
    cardsSubmitted,
    waitingToShip: waiting,
    pastShipBy,
    unseenErrors,
    triage: { found: dismissed + queued + reviewLeft, ignore: dismissed, ingest: queued, review: reviewLeft },
  };
}

export async function payoutDigestLines(now: Date): Promise<{ lines: string[]; notes: string[]; alert: boolean } | undefined> {
  const rows = await prisma.setting.findMany({ where: { key: 'bg_payout_watch' } });
  const all = rows.map(r => watchLines(parseWatchState(r.value), now.getTime()));
  const lines = all.flatMap(a => a.lines);
  const notes = all.flatMap(a => a.notes);
  return lines.length || notes.length ? { lines, notes, alert: all.some(a => a.alert) } : undefined;
}

let running = false;

/** The email did not take its lines for this long: they go to the owner's phone instead, once a day. */
export const DIGEST_FALLBACK_AFTER_MS = 3 * 60 * 60 * 1000;
const FALLBACK_KEY = 'digest_fallback_sent_on';

/**
 * Write the post's result down and, when the email has been failing for a while, push its ALERT lines to the owner's phone. The
 * lines already passed the privacy rule (lib/digestPrivate.ts), so the push says no more than the email would have.
 */
async function digestResult(ownerId: number, error: string | null, lines: string[], now: Date): Promise<void> {
  await recordChannel(ownerId, 'digest', error, now);
  if (error == null) return;
  const rec = await prisma.alertChannel.findUnique({ where: { userId_channel: { userId: ownerId, channel: 'digest' } } });
  const alerts = lines.filter(l => l.startsWith(ALERT_PREFIX)).map(l => l.slice(ALERT_PREFIX.length));
  const today = la(now).day;
  if (!alerts.length || !rec?.failingSince || now.getTime() - rec.failingSince.getTime() < DIGEST_FALLBACK_AFTER_MS || !inSendHours(now)) return;
  if ((await getSetting(ownerId, FALLBACK_KEY))?.value === today) return;
  const { creds } = await pushoverSetup(ownerId);
  if (!creds) return;
  await sendPushover(creds.key, creds.token, fitDigestLines(alerts.map(text => ({ text, weight: 1 })), PUSHOVER_MAX_MESSAGE), 'Daily email is not working: its alerts');
  await upsertSetting(ownerId, FALLBACK_KEY, today);
}

/** Resolves to null when the lines went out, else to the reason. */
export async function runDigestLines(now: Date = new Date()): Promise<string | null> {
  if (digestSetup() !== 'ready') return 'not set up on the server'; // Settings says so (lib/alertHealth.ts)
  if (running) return 'already running';
  running = true;
  let ownerId: number | null = null;
  let problem: string | null = null;
  try {
    // The owner's id scopes the digest to their rows plus untagged ones (lib/digestScope.ts); a failed lookup
    // falls back to null, i.e. the old all-user counts, rather than an empty digest.
    ownerId = await getOwnerUserId().catch(() => null);
    const owner = ownerId;
    // The action section is as of now whichever day is posted; a failed query costs it, not the day's counts.
    const actions = await actionGroupsFor(now, ownerId).catch(e => { console.warn('[digest-lines] action query failed:', String(e).slice(0, 160)); return undefined; });
    // Commitments that will miss their deadline; a failed query costs only this line.
    const expiryRisks = ownerId == null ? undefined : await loadCommitmentRisks(ownerId, now).catch(e => { console.warn('[digest-lines] expiry risk query failed:', String(e).slice(0, 160)); return undefined; });
    // BG payout watcher lines, from the state the payout step saved; a failed read costs only these lines.
    const payout = await payoutDigestLines(now).catch(() => undefined);
    // Short pays and cheaper-commitment fills still open to dispute; a failed query costs only this section.
    const timeSensitive = await loadTimeSensitive(ownerId).then(items => ({ items, now })).catch(e => { console.warn('[digest-lines] time-sensitive query failed:', String(e).slice(0, 160)); return undefined; });
    // Cards CardCenter still has reported; a failed read costs only these lines.
    const cardIssues = ownerId == null ? undefined : await openCardIssues(ownerId, now).catch(e => { console.warn('[digest-lines] card issue query failed:', String(e).slice(0, 160)); return undefined; });
    // Bank-link audit counts for the owner; a failed audit costs only its line.
    const bankAudit = ownerId == null ? undefined : await auditCountsFor(ownerId).then(c => ({ unexplained: c.unexplained, problems: c.problems })).catch(e => { console.warn('[digest-lines] bank audit failed:', String(e).slice(0, 160)); return undefined; });
    // Budget categories over their limit, a count; a failed read costs only this line.
    const budgetOver = ownerId == null ? undefined : await budgetOverCount(ownerId).catch(() => undefined);
    const cardsOver = ownerId == null ? undefined : await cardsNewlyOver(ownerId);
    for (const back of daysToPost(now)) {
      const { day, start, end } = dayWindow(now, back);
      const counts = await countsFor(start, end, now, ownerId);
      // A failed reset query costs the reset lines, not the day's counts.
      const orders = await resetOrdersFor(day, ownerId).catch(e => { console.warn('[digest-lines] reset query failed:', String(e).slice(0, 160)); return null; });
      // Only while Pushover does not work: this email is then the only thing that says it.
      const money = owner == null ? null : await moneyFallback(owner, day, now).catch(e => { console.warn('[digest-lines] money missing failed:', String(e).slice(0, 160)); return null; });
      const { lines, needsYou } = buildDigestLines({ ...counts, cardsOver, ...(money?.lines.length ? { moneyMissing: money.lines } : {}), ...(payout ? { payout } : {}), ...(bankAudit ? { bankAudit } : {}), ...(cardIssues ? { cardIssues } : {}), ...(orders ? { resets: { day, orders } } : {}), ...(actions ? { actions } : {}), ...(expiryRisks ? { expiryRisks } : {}), ...(timeSensitive ? { timeSensitive } : {}), ...(budgetOver ? { budget: { over: budgetOver } } : {}) });
      const r = await postDigestLines(day, lines, needsYou);
      // 404: the queue has no such route. 503: it has no key yet. Tried again next tick, but nobody gets the lines meanwhile.
      problem = r.result === 'sent' ? null : r.result === 'skipped' ? `the email queue answered ${r.status}: it does not take the lines yet` : `${r.status ?? 'no answer'} ${r.error ?? ''}`.trim();
      if (problem) console.warn(`[digest-lines] ${day} not sent: ${problem}`);
      if (owner != null) {
        await digestResult(owner, problem, lines, now).catch(e => console.warn('[digest-lines] result not handled:', String(e).slice(0, 160)));
        if (!problem && money) await moneyFallbackSent(owner, money.keys, money.urgentKeys, now);
      }
      if (r.result === 'skipped') break;
    }
  } catch (e) {
    problem = String(e).slice(0, 160);
    console.error('[digest-lines] tick failed:', e);
  } finally {
    running = false;
  }
  if (ownerId != null) await recordCheck(ownerId, 'digest', problem, now).catch(() => {});
  return problem;
}

export function startDigestLines(): void {
  const run = gated('digest-lines', runDigestLines);
  setTimeout(() => { void run(); }, 5 * 60 * 1000);
  setInterval(() => { void run(); }, TICK_MS);
}
