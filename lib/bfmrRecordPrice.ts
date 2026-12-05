// Puts what BFMR paid on its paid orders (rule: lib/bfmrRecordRaise.ts). Writes past the lock: the lock keeps syncs from
// overwriting a confirmed payment, and BFMR's payment email, or failing that the amount_paid on the order's reservations, is
// BFMR's own record of that payment. Run after an email is recorded, at the end of each BFMR sync, and after an order's sale
// price is rebuilt from its links, so neither undoes it.
import { prisma } from '@/lib/db';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { emailCentsByOrder, recordRaise, paidCentsByOrder, heldByBox } from '@/lib/bfmrRecordRaise';
import { loadBfmrPaidRes } from '@/lib/bfmrPaidRes';
import { bfmrBatches, bfmrBoxKey, bfmrPaidCents, bfmrSharedBoxTotals, type BfmrPaidRes } from '@/lib/groupPaymentDay';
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
  /** counted: the part of the package's payment that falls on items with a counted link (an unlinked item's share is not an order's). */
  boxes: { orders: number[]; cents: number; key: string; counted: number }[];
  /** Per order, what the links its sale price is priced from give at the locked basis: total_payout prorated by link qty / reservation qty. */
  lockedCents: Map<number, number>;
  /** Every order linked to a loaded reservation (for an order scope: the orders of the packages touched). */
  orderIds: Set<number>;
  /** Per order, the payments (a package, or a lone reservation) its paid reservations belong to. */
  units: Map<number, Set<string>>;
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
 * orders of each package paid as one. A user's sync takes the reservations paid in the last 200 days as seeds, an order-id scope takes its orders; both then read the
 * same connected set (every reservation of the packages those belong to, and the orders linked there, however old), so an order is judged the same way in both.
 */
async function reservationPaid(scope: { userId: number } | { orderIds: number[] }, emailOrderIds: number[] = []): Promise<ResPaid> {
  const users: number[] = 'userId' in scope ? [scope.userId]
    : [...new Set((await Promise.all(chunks([...new Set(scope.orderIds)]).map(c => prisma.order.findMany({ where: { id: { in: c } }, select: { userId: true } })))).flat()
      .map(o => o.userId).filter((u): u is number => u != null))];
  const out: ResPaid = { byOrder: new Map(), boxes: [], lockedCents: new Map(), orderIds: new Set(), units: new Map() };
  for (const userId of users) {
    const loaded = await loadBfmrPaidRes(userId, 'userId' in scope ? { connected: true, orderIds: emailOrderIds } : { orderIds: scope.orderIds });
    const { rs, lockedCents } = await pricedPaidRes(loaded);
    for (const [o, cents] of bfmrBatches(rs, true).paidByOrder) out.byOrder.set(o, cents);
    const itemCents = bfmrPaidCents(rs, true);
    for (const b of bfmrSharedBoxTotals(rs)) {
      const counted = rs.filter(r => r.links.length > 0 && bfmrBoxKey(r) === b.key).reduce((a, r) => a + (itemCents.get(r.id) ?? 0), 0);
      out.boxes.push({ ...b, counted });
    }
    for (const [o, c] of lockedCents) out.lockedCents.set(o, c);
    for (const r of rs) {
      // A reservation with no amount_paid is no known payment (an email may name it), so it must not split an order into two.
      if (!(r.amountPaid != null && r.amountPaid > 0)) { for (const l of r.links) out.orderIds.add(l.orderId); continue; }
      const unit = bfmrBoxKey(r) ?? `res:${r.id}`;
      for (const l of r.links) { out.orderIds.add(l.orderId); (out.units.get(l.orderId) ?? out.units.set(l.orderId, new Set()).get(l.orderId)!).add(unit); }
    }
  }
  return out;
}

/**
 * A package some of whose orders have an email: the others split what is left of its payment (the payment of its counted linked items minus
 * the emailed amounts) by their reservation shares, never the whole amount, so the orders add up to the payment. Only when every order of the
 * package is in no other payment, so an email total is that package's alone. Returns the new paid cents per such order.
 */
function splitRest(boxes: ResPaid['boxes'], email: ReadonlyMap<number, number>, res: ResPaid): Map<number, number> {
  const out = new Map<number, number>();
  for (const b of boxes) {
    if (!b.orders.every(o => res.units.get(o)?.size === 1)) continue;
    const rest = b.orders.filter(o => !email.has(o));
    if (rest.length === 0 || rest.length === b.orders.length || !rest.every(o => res.byOrder.has(o))) continue;
    const remaining = b.counted - b.orders.reduce((a, o) => a + (email.get(o) ?? 0), 0);
    const weight = rest.reduce((a, o) => a + res.byOrder.get(o)!, 0);
    if (!(remaining > 0) || !(weight > 0)) continue;
    let given = 0;
    rest.forEach((o, i) => {
      const share = i === rest.length - 1 ? remaining - given : Math.floor(remaining * res.byOrder.get(o)! / weight);
      given += share;
      out.set(o, share);
    });
  }
  return out;
}

/**
 * The price before this path raised it: bgExpectedPayout stays at the tracker's amount when only the paid price is raised.
 * A price only goes up from there; a raised price may move again, but never below that (a short payment keeps its price).
 */
function preRaiseCents(paid: number, expected: number | null): number {
  const cur = Math.round(paid * 100), base = expected == null ? null : Math.round(expected * 100);
  return base != null && base < cur ? base : cur;
}

/** Raise paid BFMR orders to what BFMR paid; returns how many changed. Scope: one user's orders, or the given orders. */
export async function applyBfmrRecordPrices(scope: { userId: number } | { orderIds: number[] }): Promise<number> {
  if ('orderIds' in scope && scope.orderIds.length === 0) return 0;
  const payment = { group: 'bfmr', ...('userId' in scope ? { userId: scope.userId } : {}) };
  const select = { orderId: true, amountCents: true, payment: { select: { externalRef: true, paidDate: true } } } as const;
  // A user's sync reads the reservations of every order with a real email too (seeds beside the window's), so it prices each order it touches
  // from the same connected set an order scope reads, even one whose packages are all outside the window.
  const allEmails = 'userId' in scope ? await prisma.groupPaymentOrder.findMany({ where: { payment }, select }) : null;
  // Only a real email seeds: the `bfmr-YYYY-MM-DD` rows the payment-day recorder builds from reservations are never pruned and would pull
  // a user's whole BFMR history into every sync.
  const toEmailRows = (rs: NonNullable<typeof allEmails>) => rs.map(r => ({ orderId: r.orderId, amountCents: r.amountCents, externalRef: r.payment.externalRef, paidDate: r.payment.paidDate }));
  const res = await reservationPaid(scope, allEmails ? [...emailCentsByOrder(toEmailRows(allEmails)).keys()] : []);
  // Emails for every order of the packages touched, so a package reads the same whichever way the run is scoped.
  const emailIds = 'orderIds' in scope ? [...new Set([...scope.orderIds, ...res.orderIds])] : null;
  const rows = emailIds
    ? (await Promise.all(chunks(emailIds).map(ids => prisma.groupPaymentOrder.findMany({ where: { orderId: { in: ids }, payment }, select })))).flat()
    : allEmails!;
  const email = emailCentsByOrder(toEmailRows(rows));
  // An email is not tied to a package, so an order in more than one payment cannot be compared with one package: its reservations decide.
  for (const o of [...email.keys()]) if ((res.units.get(o)?.size ?? 0) > 1) email.delete(o);
  const inScope = 'orderIds' in scope ? new Set(scope.orderIds) : null;
  const paid = paidCentsByOrder(email, res.byOrder, inScope);
  // The others split what is left after each emailed order's price AS IT WILL BE: its email when that is a valid raise, else its pre-raise price
  // (a short email reverts a raised price), so the package's orders still add up to its payment.
  const emailed = [...new Set(res.boxes.filter(b => b.orders.some(o => email.has(o))).flatMap(b => b.orders.filter(o => email.has(o))))];
  const priceNow = new Map<number, number>(email);
  for (const o of (await Promise.all(chunks(emailed).map(ids => prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, bgPaidAmount: true, bgExpectedPayout: true } })))).flat()) {
    if (o.bgPaidAmount == null) continue;
    const ref = preRaiseCents(o.bgPaidAmount, o.bgExpectedPayout);
    priceNow.set(o.id, recordRaise(ref, email.get(o.id)) ?? ref);
  }
  for (const [o, c] of splitRest(res.boxes, priceNow, res)) if (!inScope || inScope.has(o)) paid.set(o, c);
  if (paid.size === 0) return 0;
  const boxes = res.boxes.map(b => b.orders).filter(b => b.some(o => paid.has(o)));
  const boxOrders = [...new Set(boxes.flat())];
  const tracker = new Map((await Promise.all(chunks(boxOrders).map(ids => prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, bgPaidAmount: true, bgExpectedPayout: true } })))).flat()
    .map(o => [o.id, o.bgPaidAmount == null ? null : preRaiseCents(o.bgPaidAmount, o.bgExpectedPayout)] as const));
  const held = heldByBox(boxes, res.byOrder, tracker);
  // Paid in full: the paid amount is the sale price (a split order with a leg unpaid has paid < sale price, and salePriceSynced
  // alone does not say so). No return: a return nets the price below BFMR's gross, and the payment must not undo that.
  const orders = (await Promise.all(chunks([...paid.keys()]).map(ids => prisma.order.findMany({
    where: { id: { in: ids }, cancelled: false, salePriceSynced: true, bgPaidAmount: { not: null }, returns: { none: { status: { not: 'cancelled' } } } },
    select: { id: true, salePrice: true, bgPaidAmount: true, bgExpectedPayout: true, buyer: { select: { name: true } } },
  })))).flat();
  let changed = 0;
  for (const o of orders) {
    if (!bfmrOwnsPayout(o.buyer?.name) || o.salePrice == null || Math.round(o.salePrice * 100) !== Math.round((o.bgPaidAmount ?? 0) * 100)) continue;
    if (held.has(o.id) && !email.has(o.id)) continue;
    const cur = Math.round((o.bgPaidAmount ?? 0) * 100);
    const ref = preRaiseCents(o.bgPaidAmount ?? 0, o.bgExpectedPayout);
    // From the reservations alone, or to lower a raised price: only when the pre-raise price is what the links the sale price counts give.
    if ((!email.has(o.id) || ref < cur) && res.lockedCents.get(o.id) !== ref) continue;
    // No valid new price: back to the pre-raise price, not a price raised earlier.
    const to = recordRaise(ref, paid.get(o.id)) ?? ref;
    if (to === cur) continue;
    await prisma.order.update({ where: { id: o.id }, data: { salePrice: to / 100, bgPaidAmount: to / 100 } });
    changed++;
  }
  return changed;
}
