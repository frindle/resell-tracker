import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { trackingUserId } from '@/lib/amazonTracking';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { withKeyedLock } from '@/lib/keyedLock';
import { orderEvidenceKey } from '@/lib/merchantDelivery';
import { paymentStatus } from '@/lib/paymentStatus';
import { displayPaymentStatus, allGiftCardsSubmitted } from '@/lib/orderDisplayStatus';
import {
  parseState, addVisits, pickAuto, pickClick, completeStage, markListRead, pauseAuto, resumeAuto,
  markRead, settleAutoRun, dropWaitingTrack, reopenOverdue, reopenOrders, overdueSince, CLICK_RECENT_READ_MS,
  planAmazonVisit, closeNoJobEntries, pickPayments, pickPaymentOrder, tiedOrderIds, openChargeOrders, OPEN_CHARGE_ORDER_DAYS, OPEN_CHARGE_DAYS, paymentsPlanPayload, PAYMENTS_PAYLOAD_MARK, type VisitState, type Visit, type Stage,
} from '@/lib/amazonVisitPlan';

// Database side of lib/amazonVisitPlan.ts. The pending list and the limits'
// bookkeeping live in one per-user Setting row (no table of their own).

export const VISIT_AMAZON = 'VISIT_AMAZON';
const KEY = 'amazon_visit_state';
/** A running visit command older than this is treated as dead. */
const RUNNING_STALE_MS = 30 * 60_000;
const digits = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '');

async function load(uid: number): Promise<VisitState> {
  return parseState((await getSetting(uid, KEY))?.value);
}
async function save(uid: number, s: VisitState): Promise<void> {
  await upsertSetting(uid, KEY, JSON.stringify(s));
}
/**
 * Every change is "load the row, modify, save the whole row". A page POST and a
 * command report often arrive together, so each change takes its turn here
 * and none overwrites another's.
 */
const locked = <T>(uid: number, work: () => Promise<T>) => withKeyedLock(`${KEY}:${uid}`, work);

export type EmailVisitHint = { order: string; kind: string; link?: string | null };

/**
 * An imported ORDER or SHIPPED email: compare it with the row it produced and
 * queue the visit it still needs. Null when this user's Amazon account is not
 * the one the browser is signed in to.
 */
export async function queueEmailVisits(uid: number, hints: readonly EmailVisitHint[], now = new Date()): Promise<{ queued: number } | null> {
  if (uid !== trackingUserId()) return null;
  if (!hints.length) return { queued: 0 };
  const rows = await prisma.order.findMany({
    where: { userId: uid, platform: 'Amazon', orderNumber: { in: [...new Set(hints.map(h => h.order))] } },
    select: { orderNumber: true, cardId: true, shippingAddress: true, cost: true, itemDescription: true, trackingNumbers: true, cancelled: true, giftCards: { select: { ccSubmittedAt: true, ccGiftCardId: true } } },
  });
  const byNum = new Map(rows.map(r => [digits(r.orderNumber), { ...r, finished: allGiftCardsSubmitted(r.giftCards) }]));
  const adds: { order: string; url?: string | null; stages: Stage[] }[] = [];
  for (const h of hints) {
    const row = byNum.get(digits(h.order));
    if (!row) continue;
    const d = planAmazonVisit(h.kind, row);
    if (d.stages.length) adds.push({ order: h.order, url: h.link, stages: d.stages });
  }
  if (!adds.length) return { queued: 0 };
  await locked(uid, async () => save(uid, addVisits(await load(uid), adds, now)));
  console.log(`[amazon-visits] queued ${adds.length} order visit(s) user=${uid}`);
  return { queued: adds.length };
}

/**
 * Ask for the order's detail page again (items, amount, card), even when an earlier read finished that stage: a Darkbloom
 * purchase needs the real item names before it goes to the ledger. Null when this is not the browser's Amazon account.
 */
export async function queueDetailVisit(uid: number, order: string, link?: string | null, now = new Date()): Promise<{ queued: number } | null> {
  if (uid !== trackingUserId()) return null;
  await locked(uid, async () => {
    const st = await load(uid);
    const reopened = { ...st, entries: st.entries.map(e => (digits(e.order) === digits(order) ? { ...e, done: e.done.filter(s => s !== 'detail') } : e)) };
    await save(uid, addVisits(reopened, [{ order, url: link, stages: ['detail'] }], now));
  });
  return { queued: 1 };
}

/**
 * Finishes stages the tracker no longer needs (order cancelled, gone, finished or digital with nothing to fill, tracking arrived since).
 * With `timerAt` (an automatic run), an order already read that waits for its shipping email is let go too.
 */
async function refresh(uid: number, state: VisitState, timerAt?: Date): Promise<VisitState> {
  const open = state.entries.filter(e => e.stages.length);
  if (!open.length) return state;
  const rows = await prisma.order.findMany({
    where: { userId: uid, platform: 'Amazon', orderNumber: { in: open.map(e => e.order) } },
    select: { orderNumber: true, cancelled: true, trackingNumbers: true, cardId: true, shippingAddress: true, cost: true, itemDescription: true, shippedAt: true, expectedDeliveryEnd: true, giftCards: { select: { ccSubmittedAt: true, ccGiftCardId: true } } },
  });
  const byOrder = new Map(rows.map(r => [digits(r.orderNumber), { ...r, finished: allGiftCardsSubmitted(r.giftCards) }]));
  const kept = closeNoJobEntries(state, byOrder);
  return timerAt ? dropWaitingTrack(kept, byOrder, timerAt) : kept;
}

async function visitCommandInFlight(now: Date): Promise<boolean> {
  const n = await prisma.extensionCommand.count({
    where: {
      OR: [{ type: { in: [VISIT_AMAZON, 'SYNC_AMAZON_PAGES', 'TRACK_AMAZON'] } }, { type: 'RUN_PLAN', payload: { contains: PAYMENTS_PAYLOAD_MARK } }],
      AND: { OR: [{ status: 'pending' }, { status: 'running', updatedAt: { gte: new Date(now.getTime() - RUNNING_STALE_MS) } }] },
    },
  });
  return n > 0;
}

/** Amazon orders past their expected delivery end that are not cancelled and have no delivered carrier row. */
async function overdueOrders(uid: number, now: Date): Promise<string[]> {
  const rows = await prisma.order.findMany({
    where: { userId: uid, platform: 'Amazon', cancelled: false, expectedDeliveryEnd: { lt: now, gte: overdueSince(now) }, orderNumber: { not: null } },
    select: { id: true, orderNumber: true, trackingNumbers: true },
    orderBy: { expectedDeliveryEnd: 'desc' },
    take: 50,
  });
  // An order's own page or a delivered email is saved under its ORDER: key, so an order without a tracking number can be finished too.
  const keysOf = (r: (typeof rows)[number]) => [orderEvidenceKey(r.id)!, ...String(r.trackingNumbers ?? '').split(',').map(t => t.trim().replace(/\s+/g, '').toUpperCase()).filter(Boolean)];
  const nums = [...new Set(rows.flatMap(keysOf))];
  const done = nums.length
    ? new Set((await prisma.carrierDelivery.findMany({ where: { userId: uid, trackingNumber: { in: nums }, deliveredAt: { not: null } }, select: { trackingNumber: true } })).map(d => d.trackingNumber))
    : new Set<string>();
  return rows
    .filter(r => !keysOf(r).some(k => done.has(k)))
    .map(r => r.orderNumber!);
}

/** How far back a Sync click looks for orders still waiting on payment. */
const OPEN_ORDER_DAYS = 60;

/** Amazon orders from the last OPEN_ORDER_DAYS that are not paid or processed (every gift card submitted). */
async function openOrders(uid: number, now: Date): Promise<string[]> {
  const rows = await prisma.order.findMany({
    // shortcut: an order unpaid past OPEN_ORDER_DAYS is no longer read on a click; raise the limit if those turn up.
    where: {
      userId: uid, platform: 'Amazon', cancelled: false, lost: false, ignoredByRule: false, salePriceSynced: false,
      orderNumber: { not: null }, orderDate: { gte: new Date(now.getTime() - OPEN_ORDER_DAYS * 86_400_000) },
    },
    select: {
      orderNumber: true, lost: true, cancelled: true, salePriceSynced: true, salePrice: true, bgPaidAmount: true, bgClaimPaidAmount: true,
      bgExpectedPayout: true, bgCredited: true, bgShortPaid: true, bfmrStatus: true, overdueAt: true,
      buyer: { select: { name: true } },
      returns: { select: { status: true, quantity: true } },
      commitmentLinks: { select: { quantity: true } },
      bfmrLinks: { select: { quantity: true } },
      giftCards: { select: { ccSubmittedAt: true, ccGiftCardId: true } },
    },
  });
  return rows
    .filter(o => !['paid', 'processed'].includes(displayPaymentStatus(paymentStatus({ ...o, overdueAt: o.overdueAt?.toISOString() ?? null }), o)))
    .map(o => o.orderNumber!);
}

/** Amazon orders without a bank charge that an open, unexplained Amazon charge has the amount of (a delayed shipment is charged weeks later). */
async function lateChargeOrderIds(uid: number, now: Date): Promise<number[]> {
  const charges = await prisma.bankTransaction.findMany({
    where: {
      userId: uid, matchStatus: 'unmatched', pending: false, amountCents: { lt: 0 },
      postedDate: { gte: new Date(now.getTime() - OPEN_CHARGE_DAYS * 86_400_000).toISOString().slice(0, 10) },
      OR: [{ description: { contains: 'amazon' } }, { description: { contains: 'amzn' } }],
    },
    select: { postedDate: true, amountCents: true },
  });
  if (!charges.length) return [];
  const orders = await prisma.order.findMany({
    where: { userId: uid, platform: 'Amazon', cancelled: false, orderNumber: { not: null }, orderDate: { gte: new Date(now.getTime() - (OPEN_CHARGE_DAYS + OPEN_CHARGE_ORDER_DAYS + 1) * 86_400_000) } },
    select: { id: true, orderDate: true, cost: true },
  });
  const fits = openChargeOrders(charges, orders).map(o => o.id);
  const linked = await prisma.bankMatch.findMany({ where: { userId: uid, kind: 'order_charge', refId: { in: fits } }, select: { refId: true } });
  const done = new Set(linked.map(l => l.refId));
  return fits.filter(id => !done.has(id));
}

/** Amazon orders that an open bank charge could belong to and that have no charge read from Amazon yet. */
async function tiedOrders(uid: number, now: Date): Promise<string[]> {
  const open = await prisma.bankTransaction.findMany({ where: { userId: uid, matchStatus: 'suggested' }, select: { suggestion: true } });
  const ids = [...tiedOrderIds(open.map(t => t.suggestion)), ...await lateChargeOrderIds(uid, now)];
  if (!ids.length) return [];
  const orders = await prisma.order.findMany({ where: { userId: uid, id: { in: ids }, platform: 'Amazon', orderNumber: { not: null } }, select: { orderNumber: true } });
  const read = await prisma.amazonCharge.findMany({ where: { userId: uid, orderNumber: { in: orders.map(o => o.orderNumber!) } }, select: { orderNumber: true } });
  const known = new Set(read.map(r => r.orderNumber));
  return orders.map(o => o.orderNumber!).filter(n => !known.has(n));
}

/**
 * Called when the extension polls for commands: when an email's random delay
 * has passed, hands it a VISIT_AMAZON command (a few orders, within the day's
 * budget). Nothing while paused, while another Amazon command is waiting or
 * running, or when nothing is due.
 */
export async function materializeAutoVisits(now = new Date()): Promise<number> {
  const uid = trackingUserId();
  return locked(uid, async () => {
    const loaded = await load(uid);
    if (loaded.pausedAt) return 0;
    if (await visitCommandInFlight(now)) return 0;
    // Orders past their expected date get their order page read again (at most every 12h each).
    const state = reopenOverdue(loaded, await overdueOrders(uid, now), now);
    const refreshed = await refresh(uid, state, now);
    const { visits, state: picked } = pickAuto(refreshed, now);
    // With no order run to send, the daily Your Payments plan run goes (same budget, same one-at-a-time rule).
    const pay = visits.length ? { due: false, state: picked } : pickPayments(picked, now);
    // With that done too, one order's own payments page, when a bank charge could be several orders' or a late one's.
    const one = visits.length || pay.due ? { order: null, state: pay.state } : pickPaymentOrder(pay.state, await tiedOrders(uid, now), now);
    const next = one.state;
    // The command first: if it cannot be created, the orders keep their try.
    if (visits.length) {
      await prisma.extensionCommand.create({ data: { type: VISIT_AMAZON, targetBrowser: AMAZON_EXTENSION_TARGET, payload: JSON.stringify({ userId: uid, visits }) } });
    }
    if (pay.due) {
      await prisma.extensionCommand.create({ data: { type: 'RUN_PLAN', targetBrowser: AMAZON_EXTENSION_TARGET, payload: paymentsPlanPayload() } });
      console.log(`[amazon-visits] queued Your Payments plan run user=${uid}`);
    }
    if (one.order) {
      await prisma.extensionCommand.create({ data: { type: 'RUN_PLAN', targetBrowser: AMAZON_EXTENSION_TARGET, payload: paymentsPlanPayload(one.order) } });
      console.log(`[amazon-visits] queued one order's payments page user=${uid}`);
    }
    if (state !== loaded || refreshed !== state || next !== refreshed) await save(uid, next);
    if (visits.length) console.log(`[amazon-visits] queued run of ${visits.length} order(s) user=${uid}`);
    return visits.length + (pay.due || one.order ? 1 : 0);
  });
}

/**
 * "Sync Amazon" was clicked: resumes email-triggered visits, queues every unpaid order's page again (tracking page too
 * while it has no tracking), and returns this run's visits. A click always reads the order list, back to the first
 * order the tracker already has, so new orders come in. Orders past the click's cap stay queued for the next runs.
 */
export async function pickClickVisits(uid: number, now = new Date()): Promise<{ visits: Visit[]; listDue: boolean }> {
  return locked(uid, async () => {
    const reopened = reopenOrders(await load(uid), await openOrders(uid, now), ['detail', 'track'], CLICK_RECENT_READ_MS, now);
    const state = resumeAuto(await refresh(uid, reopened));
    const { visits, state: next } = pickClick(state, now);
    await save(uid, next);
    return { visits, listDue: true };
  });
}

/**
 * An automatic run ended (the extension reported its command done or failed).
 * Orders it was sent to whose pages the tracker did not read since the command
 * was queued go back in line after a short wait.
 *
 * opts.refund: the run never reached its orders (another run was going, or a
 * block page stopped it), so they get their try back.
 */
export async function settleAutoVisits(
  uid: number,
  visits: readonly { orderNumber: string; stages?: readonly Stage[] }[],
  since: Date,
  opts: { refund?: boolean } = {},
  now = new Date(),
): Promise<number> {
  const orders = visits.map(v => v.orderNumber);
  return locked(uid, async () => {
    const state = await load(uid);
    const settled = settleAutoRun(state, orders, since, now, !!opts.refund);
    if (settled === state) return 0;
    await save(uid, settled);
    const unread = settled.entries.filter((e, i) => e !== state.entries[i]).length;
    if (unread) console.log(`[amazon-visits] run ended with ${unread} of ${orders.length} order(s) unread; back in line${opts.refund ? ' (try refunded)' : ''} user=${uid}`);
    return unread;
  });
}

/** An automatic run stopped at a sign-in, CAPTCHA or block page: no more until the next Sync click. */
export async function pauseAutoVisits(uid: number, now = new Date()): Promise<void> {
  await locked(uid, async () => save(uid, pauseAuto(await load(uid), now)));
}

export type CapturedVisit = { kind: 'orders' | 'detail' | 'tracking'; ok: boolean; orderNumber?: string; hasTracking?: boolean; /** False when the tracker is in compare mode (nothing was written). */ applied?: boolean };

/** A page the tracker just read: finishes the stage it covered, or notes the list read. */
export async function recordCapturedPage(uid: number, c: CapturedVisit, now = new Date()): Promise<void> {
  if (!c.ok) return;
  await locked(uid, async () => {
    const state = await load(uid);
    let next = state;
    if (c.kind === 'orders') next = markListRead(state, now);
    else if (c.orderNumber) {
      // In compare mode a detail page fills nothing, so its stage stays pending
      // (a later Sync click reads it again once apply is on).
      const detail: Stage[] = c.applied === false ? [] : ['detail'];
      const stages: Stage[] = c.kind === 'detail' ? [...detail, ...(c.hasTracking ? ['track' as Stage] : [])] : ['track'];
      // The read is noted even when it finishes nothing: that is what tells a
      // run that worked from one whose pages never arrived.
      next = markRead(stages.length ? completeStage(state, c.orderNumber, stages) : state, c.orderNumber, now);
    }
    if (next !== state) await save(uid, next);
  });
}
