// Paid orders and what their deposits have cleared (Books P3 step 3c). Reads only.
import { prisma } from '../../db';
import { loadOrders, getGoLive, readOpeningInput, todayLA } from '../service.ts';
import { orderState, orderDay, depositPaidDay, isGiftCardOrder } from '../orderPostings.ts';
import { laDay } from '../dates.ts';
import { PrismaStore } from '../prismaStore.ts';
import { cents } from '../money.ts';
import { clearedByOrder, agingByBuyer, isPreFeed, goLiveCheckSum, inGoLiveWindow, goLiveCheckStart, type PayoutLink } from '../payoutReview.ts';
import type { MatchPayout, MatchGroupPayment } from '../match.ts';
import { bfmrBatches, commonBuyerId, dayOf, dedupBfmrPayments, type BfmrBatch, type BfmrPaidRes } from '../../groupPaymentDay.ts';

export type PayoutOrder = MatchPayout & {
  orderNumber: string | null; platform: string; itemDescription: string | null; buyerName: string | null;
  orderDay: string; saleCents: number; finalPay: boolean;
  /** Paid more than 30 days before the bank history starts: its deposit predates the feed and can never be linked. */
  preFeed: boolean;
  /** A gift card order paid in parts whose last part is still to come: listed for what its paid parts came to (see loadPayoutOrders). */
  partPaid?: boolean;
};

export async function loadPayoutLinks(userId: number): Promise<PayoutLink[]> {
  const rows = await prisma.bankMatch.findMany({ where: { userId, kind: { in: ['payout', 'payout_shortfall'] } } });
  return rows.map(r => ({ txnId: r.txnId, kind: r.kind, refId: r.refId, amountCents: r.amountCents, note: r.note }));
}

const BFMR_BATCH_DAYS = 200;

const num = (v: unknown): number | null => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/**
 * BFMR's payment batches, derived from the reservations the BFMR sync already stored (no table, no API call): every reservation
 * with a paid date in the last 200 days, grouped by that day, amounts from amount_paid (raw JSON; a package's payment, counted once
 * per package, see bfmrPaidCents) with total_payout only where amount_paid is absent, spread over the orders each is linked to. Also what BFMR actually paid per order.
 */
export async function loadBfmrPaid(userId: number, now = new Date()): Promise<{ batches: (BfmrBatch & { buyerId: number | null })[]; paidByOrder: Map<number, number> }> {
  const since = new Date(now.getTime() - BFMR_BATCH_DAYS * 86400000);
  const rows = await prisma.bfmrReservation.findMany({
    where: { userId, datePaid: { gte: since } },
    select: { id: true, qty: true, datePaid: true, totalPayout: true, trackingNumber: true, raw: true, orderLinks: { select: { orderId: true, quantity: true } } },
  });
  const rs: BfmrPaidRes[] = [];
  for (const r of rows) {
    let rawPaid: unknown = null, rawDay: string | null = null, weight: number | null = null;
    try {
      const j = r.raw ? JSON.parse(r.raw) as Record<string, unknown> : {};
      rawPaid = j.amount_paid; rawDay = dayOf(typeof j.date_paid === 'string' ? j.date_paid : null);
      const price = num(j.payout_price), got = num(j.qty_received);
      weight = price != null && got != null ? price * got : null;
    } catch { /* no raw */ }
    const day = rawDay ?? (r.datePaid ? r.datePaid.toISOString().slice(0, 10) : null);
    if (!day) continue;
    rs.push({ id: r.id, qty: r.qty, day, amountPaid: num(rawPaid), totalPayout: r.totalPayout, links: r.orderLinks, box: r.trackingNumber, weight });
  }
  const { batches, paidByOrder } = bfmrBatches(rs);
  const ids = [...new Set(batches.flatMap(b => b.orders.map(o => o.orderId)))];
  const buyerBy = new Map((await prisma.order.findMany({ where: { userId, id: { in: ids } }, select: { id: true, buyerId: true } })).map(o => [o.id, o.buyerId]));
  return { batches: batches.map(b => ({ ...b, buyerId: commonBuyerId(b.orders.map(o => buyerBy.get(o.orderId) ?? null)) })), paidByOrder };
}

/** The groups' own payments (stored by their syncs, plus BFMR's derived batches) with the orders each paid, for the deposit matcher. */
export async function loadGroupPayments(userId: number): Promise<MatchGroupPayment[]> {
  const rows = await prisma.groupPayment.findMany({ where: { userId }, include: { orders: true } });
  const bfmr = (await loadBfmrPaid(userId)).batches;
  const ids = [...new Set([...rows.map(r => r.buyerId), ...bfmr.map(b => b.buyerId)].filter((b): b is number => b != null))];
  const names = new Map((await prisma.buyer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(b => [b.id, b.name]));
  // a day already stored (lib/bfmrPaymentGroups.ts) is not also derived, or one deposit would see the same payment twice
  const storedDays = new Set(rows.filter(r => r.group === 'bfmr').map(r => r.externalRef));
  const derived: MatchGroupPayment[] = bfmr.filter(b => !storedDays.has(`bfmr-${b.day}`) || b.ref !== `bfmr:${b.day}`).map((b, i) => ({
    id: -(i + 1), group: 'bfmr', ref: b.ref, buyerId: b.buyerId, buyerName: b.buyerId != null ? names.get(b.buyerId) ?? null : null,
    paidDay: b.day, amountCents: b.amountCents, orders: b.orders,
  }));
  // BFMR's own payment email (any other bfmr ref) wins over the same deposit rebuilt from reservations (see dedupBfmrPayments)
  return dedupBfmrPayments([...rows.map(r => ({
    id: r.id, group: r.group, ref: `${r.group}:${r.externalRef}`, buyerId: r.buyerId, buyerName: r.buyerId != null ? names.get(r.buyerId) ?? null : null, paidDay: r.paidDate, amountCents: r.amountCents,
    orders: r.orders.map(o => ({ orderId: o.orderId, cents: o.amountCents })),
  })), ...derived]);
}

/** First posted day of any bank row on the user's mapped deposit accounts (null when there are none). */
export async function bankFeedStart(userId: number): Promise<string | null> {
  const r = await prisma.bankTransaction.aggregate({ where: { userId, account: { ledgerAccountId: { not: null }, hidden: false } }, _min: { postedDate: true } });
  return r._min.postedDate ?? null;
}

/** Every paid order with its open amount (paid amount less payout / fee / returns links). Paid day: see depositPaidDay. */
export async function loadPayoutOrders(userId: number, now = new Date()): Promise<{ all: PayoutOrder[]; links: PayoutLink[]; goLive: string; feedStart: string | null }> {
  const [orders, links, goLive, feedStart] = await Promise.all([loadOrders(userId), loadPayoutLinks(userId), getGoLive(userId), bankFeedStart(userId)]);
  const live = orders.filter(o => !o.cancelled && !o.ignoredByRule && o.salePrice != null);
  // The stamped events decide it too (a gift card order stays paid once stamped), as the books do.
  const events = await new PrismaStore().eventDates(live.map(o => o.id));
  const paid = live.filter(o => orderState(o, now, events.get(o.id)).paid);
  const ids = paid.map(o => o.id);
  // A gift card order paid in parts (CardCenter spreads one order's cards over several payments, weeks apart) is not paid until
  // its last part is, so the books do not count it yet. A part already paid is money the group has sent, and its stored payment
  // names the order: list the order for what its paid parts came to, so that payment's deposit goes on it (rule 4-0), not on a guess.
  const paidIds = new Set(ids);
  const parted = live.filter(o => !paidIds.has(o.id) && isGiftCardOrder(o)).map(o => o.id);
  const partRows = parted.length === 0 ? [] : await prisma.groupPaymentOrder.findMany({
    where: { orderId: { in: parted }, amountCents: { gt: 0 }, payment: { userId, paidDate: { lte: laDay(now) } } },
    select: { orderId: true, amountCents: true, payment: { select: { paidDate: true } } },
  });
  const partBy = new Map<number, { cents: number; day: string }>();
  for (const r of partRows) {
    const prev = partBy.get(r.orderId);
    partBy.set(r.orderId, { cents: (prev?.cents ?? 0) + r.amountCents, day: prev && prev.day < r.payment.paidDate ? prev.day : r.payment.paidDate });
  }
  const [stamps, meta, buyers, bfmrPaid] = await Promise.all([
    new PrismaStore().eventStamps(ids, 'paid'),
    prisma.order.findMany({ where: { userId, id: { in: [...ids, ...partBy.keys()] } }, select: { id: true, orderNumber: true, platform: true, itemDescription: true, bgPayoutDay: true } }),
    prisma.buyer.findMany({ select: { id: true, name: true } }),
    loadBfmrPaid(userId, now),
  ]);
  const metaBy = new Map(meta.map(m => [m.id, m])), buyerBy = new Map(buyers.map(b => [b.id, b.name]));
  const cleared = clearedByOrder(links);
  const all: PayoutOrder[] = paid.map(o => {
    const S = cents(o.salePrice!), P = o.bgPaidAmount != null ? cents(o.bgPaidAmount) : S;
    const m = metaBy.get(o.id);
    const paidDay = depositPaidDay(o, stamps.get(o.id), { goLive, now });
    const open = Math.max(0, P - (cleared.get(o.id) ?? 0));
    // BFMR: bgPaidAmount is its expected total_payout; amount_paid is what it paid. When that is less, searches count what was paid.
    const actual = bfmrPaid.paidByOrder.get(o.id);
    const payOpenCents = actual != null && actual < P ? Math.max(0, actual - (P - open)) : undefined;
    return {
      orderId: o.id, buyerId: o.buyerId, paidDay, paidCents: P, openCents: open, ...(m?.bgPayoutDay ? { payoutDay: m.bgPayoutDay } : {}),
      ...(payOpenCents != null ? { payOpenCents } : {}), groupPaid: actual != null || (o.bgPaidAmount != null && o.bgPaidAmount > 0),
      orderNumber: m?.orderNumber ?? null, platform: o.platform, itemDescription: m?.itemDescription ?? null,
      buyerName: o.buyerId != null ? buyerBy.get(o.buyerId) ?? null : null, orderDay: orderDay(o), saleCents: S, finalPay: orderState(o, now, events.get(o.id)).finalPay, preFeed: isPreFeed(paidDay, feedStart),
    };
  });
  const liveBy = new Map(live.map(o => [o.id, o]));
  for (const [orderId, part] of partBy) {
    const o = liveBy.get(orderId)!, m = metaBy.get(orderId);
    all.push({
      orderId, buyerId: o.buyerId, paidDay: part.day, paidCents: part.cents, openCents: Math.max(0, part.cents - (cleared.get(orderId) ?? 0)), groupPaid: true,
      orderNumber: m?.orderNumber ?? null, platform: o.platform, itemDescription: m?.itemDescription ?? null,
      buyerName: o.buyerId != null ? buyerBy.get(o.buyerId) ?? null : null, orderDay: orderDay(o), saleCents: cents(o.salePrice!), finalPay: false,
      preFeed: isPreFeed(part.day, feedStart), partPaid: true,
    });
  }
  return { all, links, goLive, feedStart };
}

export type PreGoLiveCheck = {
  ordersCents: number; openingCents: number; differenceCents: number; orders: number;
  /** Orders paid before the bank history started (treated as deposited), left out of the sum. */
  preFeedOrders: number; preFeedCents: number; feedStart: string | null;
  goLive: string; checkStart: string; inWindow: boolean;
};

/**
 * One-time check for the Reconcile tab: orders dated before go-live that were paid before it but not yet deposited,
 * less deposits already linked on rows before go-live, against the opening's undepositedCents. Orders paid before the
 * bank history started are counted apart. The check only applies from 30 days before go-live (inWindow).
 */
export async function preGoLiveUndeposited(userId: number, now = new Date()): Promise<PreGoLiveCheck> {
  const { all, links, goLive, feedStart } = await loadPayoutOrders(userId, now);
  const early = await prisma.bankTransaction.findMany({ where: { userId, postedDate: { lt: goLive }, id: { in: [...new Set(links.map(l => l.txnId))] } }, select: { id: true } });
  const earlyIds = new Set(early.map(r => r.id));
  const clearedEarly = clearedByOrder(links.filter(l => earlyIds.has(l.txnId)));
  const sum = goLiveCheckSum(all, goLive, clearedEarly);
  const opening = (await readOpeningInput(userId)).undepositedCents ?? 0;
  return {
    ordersCents: sum.ordersCents, openingCents: opening, differenceCents: sum.ordersCents - opening, orders: sum.orders,
    preFeedOrders: sum.preFeedOrders, preFeedCents: sum.preFeedCents, feedStart,
    goLive, checkStart: goLiveCheckStart(goLive), inWindow: inGoLiveWindow(todayLA(), goLive),
  };
}

export { agingByBuyer };
