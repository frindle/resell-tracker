// Puts what BFMR paid on its paid orders (rule: lib/bfmrRecordRaise.ts). Writes past the lock: the lock keeps syncs from
// overwriting a confirmed payment, and BFMR's payment email, or failing that the amount_paid on the order's reservations, is
// BFMR's own record of that payment. Run after an email is recorded, at the end of each BFMR sync, and after an order's sale
// price is rebuilt from its links, so neither undoes it.
import { prisma } from '@/lib/db';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { emailCentsByOrder, recordRaise, RECORD_RAISE_MAX, paidCentsByOrder, heldByBox } from '@/lib/bfmrRecordRaise';
import { loadBfmrPaidRes } from '@/lib/bfmrPaidRes';
import { bfmrBatches, bfmrSharedBoxTotals, type BfmrPaidRes } from '@/lib/groupPaymentDay';
import { loadPricedLinks } from '@/lib/bfmrPricedLinks';

// SQLite caps the bound values in one statement, and a user with years of BFMR orders has thousands of ids.
const CHUNK = 500;
export function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

type ResPaid = {
  byOrder: Map<number, number>;
  boxes: { orders: number[]; cents: number }[];
  /** Per order, what the links its sale price is priced from give at the locked basis: total_payout prorated by link qty / reservation qty. */
  lockedCents: Map<number, number>;
};

/**
 * Only the links recalcBfmrSalePrice prices an order from count (lib/bfmrPricedLinks.ts): a link it leaves out (a reservation of
 * another BFMR order, a phantom parent, a foreign tracking, a cancelled reservation) must not add to what the order is paid.
 * A reservation whose priced links no longer cover its quantity is then not fully linked, so its orders get no amount.
 */
async function pricedPaidRes(rs: BfmrPaidRes[]): Promise<{ rs: BfmrPaidRes[]; lockedCents: Map<number, number> }> {
  const priced = await loadPricedLinks([...new Set(rs.flatMap(r => r.links.map(l => l.orderId)))]);
  const keep = new Set<number>(), lockedCents = new Map<number, number>();
  for (const [orderId, links] of priced) {
    let sum = 0;
    for (const l of links) { keep.add(l.id); sum += (l.reservation.totalPayout ?? 0) * l.quantity / (l.reservation.qty || 1); }
    lockedCents.set(orderId, Math.round(sum * 100));
  }
  return { rs: rs.map(r => ({ ...r, links: r.links.filter(l => l.id != null && keep.has(l.id)) })), lockedCents };
}

/**
 * What BFMR's reservations say it paid per order (bfmrBatches' paidByOrder: amount_paid only, reservations fully linked), and the
 * orders of each package paid as one. Always read over all of a user's reservations, so a package's payment is split over every
 * item in it: a user's sync reads the last 200 days; an order-id scope (an order saved or rebuilt from its links) reads all of
 * them, so an order raised once keeps that price however old its payment is.
 */
async function reservationPaid(scope: { userId: number } | { orderIds: number[] }): Promise<ResPaid> {
  const users: number[] = 'userId' in scope ? [scope.userId]
    : [...new Set((await Promise.all(chunks([...new Set(scope.orderIds)]).map(c => prisma.order.findMany({ where: { id: { in: c } }, select: { userId: true } })))).flat()
      .map(o => o.userId).filter((u): u is number => u != null))];
  const out: ResPaid = { byOrder: new Map(), boxes: [], lockedCents: new Map() };
  for (const userId of users) {
    const loaded = await loadBfmrPaidRes(userId, 'userId' in scope ? {} : { days: null });
    const { rs, lockedCents } = await pricedPaidRes(loaded);
    for (const [o, cents] of bfmrBatches(rs).paidByOrder) out.byOrder.set(o, cents);
    out.boxes.push(...bfmrSharedBoxTotals(rs));
    for (const [o, c] of lockedCents) out.lockedCents.set(o, c);
  }
  return out;
}

/** Raise paid BFMR orders to what BFMR paid; returns how many changed. Scope: one user's orders, or the given orders. */
export async function applyBfmrRecordPrices(scope: { userId: number } | { orderIds: number[] }): Promise<number> {
  if ('orderIds' in scope && scope.orderIds.length === 0) return 0;
  const payment = { group: 'bfmr', ...('userId' in scope ? { userId: scope.userId } : {}) };
  const select = { orderId: true, amountCents: true, payment: { select: { externalRef: true, paidDate: true } } } as const;
  const rows = 'orderIds' in scope
    ? (await Promise.all(chunks([...new Set(scope.orderIds)]).map(ids => prisma.groupPaymentOrder.findMany({ where: { orderId: { in: ids }, payment }, select })))).flat()
    : await prisma.groupPaymentOrder.findMany({ where: { payment }, select });
  const email = emailCentsByOrder(rows.map(r => ({ orderId: r.orderId, amountCents: r.amountCents, externalRef: r.payment.externalRef, paidDate: r.payment.paidDate })));
  const inScope = 'orderIds' in scope ? new Set(scope.orderIds) : null;
  const res = await reservationPaid(scope);
  const paid = paidCentsByOrder(email, res.byOrder, inScope);
  if (paid.size === 0) return 0;
  // A package whose emails name every one of its orders and add up to its payment: those amounts are the split, exact.
  const exact = new Set<number>();
  for (const b of res.boxes) if (b.orders.every(o => email.has(o)) && b.orders.reduce((a, o) => a + email.get(o)!, 0) === b.cents) for (const o of b.orders) exact.add(o);
  const boxes = res.boxes.map(b => b.orders).filter(b => b.some(o => paid.has(o)));
  const boxOrders = [...new Set(boxes.flat())];
  const tracker = new Map((await Promise.all(chunks(boxOrders).map(ids => prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, bgPaidAmount: true } })))).flat()
    .map(o => [o.id, o.bgPaidAmount == null ? null : Math.round(o.bgPaidAmount * 100)] as const));
  const held = heldByBox(boxes, res.byOrder, tracker);
  // Paid in full: the paid amount is the sale price (a split order with a leg unpaid has paid < sale price, and salePriceSynced
  // alone does not say so). No return: a return nets the price below BFMR's gross, and the payment must not undo that.
  const orders = (await Promise.all(chunks([...paid.keys()]).map(ids => prisma.order.findMany({
    where: { id: { in: ids }, cancelled: false, salePriceSynced: true, bgPaidAmount: { not: null }, returns: { none: { status: { not: 'cancelled' } } } },
    select: { id: true, salePrice: true, bgPaidAmount: true, buyer: { select: { name: true } } },
  })))).flat();
  let changed = 0;
  for (const o of orders) {
    if (!bfmrOwnsPayout(o.buyer?.name) || o.salePrice == null || Math.round(o.salePrice * 100) !== Math.round((o.bgPaidAmount ?? 0) * 100)) continue;
    if (held.has(o.id) && !email.has(o.id)) continue;
    const cur = Math.round((o.bgPaidAmount ?? 0) * 100);
    let to: number | null;
    if (exact.has(o.id)) {
      // the one case a price comes down: an email after a reservation raise, to the email's own amount (still within the cap)
      const e = email.get(o.id)!;
      to = e !== cur && Math.abs(e - cur) <= Math.round(cur * RECORD_RAISE_MAX) ? e : null;
    } else {
      // From the reservations alone: only when the price is what the links the sale price counts give at the sync's basis.
      if (!email.has(o.id) && res.lockedCents.get(o.id) !== cur) continue;
      to = recordRaise(cur, paid.get(o.id));
    }
    if (to == null) continue;
    await prisma.order.update({ where: { id: o.id }, data: { salePrice: to / 100, bgPaidAmount: to / 100 } });
    changed++;
  }
  return changed;
}
