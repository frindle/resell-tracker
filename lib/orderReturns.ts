import { prisma } from '@/lib/db';
import { type LineKeyed, lineKeyOf, clampReturnsToLines, soleLinkLine } from './returnClamp';
export { lineKeyOf, clampReturnsToLines, soleLinkLine };

// Partial returns, quantity-aware.
//
// The problem this solves: an order's units live in link tables
// (OrderBfmrLink / OrderCommitmentLink), each carrying a `quantity`. Sale
// price is derived from those quantities. Before this, a return was a single
// order-level `returnStatus` string, so "1 of the 3 units on this line came
// back" had nowhere to live — the order kept showing all 3 units as sold and
// the full purchase price as cost basis (order 832: $854 / 3 units, 1
// returned, still reading as 3 sold).
//
// Every OrderReturn row removes its `quantity` units from the sold count of
// its line, in EVERY status. That's deliberate: `rejected` (group refused it,
// it's shipping back to us) is just as much "not a completed sale" as
// `refunded` is. Only the money side differs — see returnedCostFor().

export * from '@/lib/returnStatus';
import { isFullyReturned, type ReturnStatus } from '@/lib/returnStatus';
import { isUntouchedSyncRow } from '@/lib/bgReturns';

/**
 * Payout for the units of a link that are still sold.
 *
 * `value` on an OrderBfmrLink is the ABSOLUTE total for the whole link (the
 * linker prefills it with the raw reservation.totalPayout), NOT a per-unit
 * rate — so a partial return has to take a proportional slice of it rather
 * than multiplying it by the remaining count.
 */
export function proratedLinkValue(value: number, lineQty: number, soldQty: number): number {
  if (soldQty <= 0) return 0;
  if (lineQty <= 0) return value;
  return (value * soldQty) / lineQty;
}

/**
 * Cost basis written off by a set of returns.
 *
 * A refunded return writes off exactly what came back. Anything still in
 * flight writes off the order's per-unit cost, so the remaining units carry
 * the remaining cost. `rejected` writes off nothing: the group sent it back
 * but no retailer refund has been opened, so that money is still spent.
 */
export function returnedCostFor(
  returns: Array<{ status: string; quantity: number; refundAmount: number | null }>,
  perUnitCost: number,
): number {
  const total = returns.reduce((sum, r) => {
    if (r.status === 'rejected' || r.status === 'cancelled') return sum; // cancelled: the return never happened
    if (r.refundAmount != null) return sum + r.refundAmount;
    return sum + perUnitCost * r.quantity;
  }, 0);
  return Math.round(total * 100) / 100;
}

/** A returnable line: one row of one of the link tables, or the order itself. */
export type ReturnableLine = {
  key: string;                    // stable id for the UI: "bfmr:12" | "commit:3" | "order"
  bfmrLinkId: number | null;
  commitmentLinkId: number | null;
  itemName: string;
  trackingNumber: string | null;
  quantity: number;               // units on the line
  returnedQuantity: number;       // units already covered by OrderReturn rows
};

function sameLine(a: LineKeyed, b: LineKeyed) {
  return a.bfmrLinkId === b.bfmrLinkId && a.commitmentLinkId === b.commitmentLinkId;
}

/**
 * Every line on the order the user can return units from, with how many units
 * are already spoken for. Orders with no group links at all still get a single
 * synthetic "whole order" line so a plain retail return is recordable.
 */
export async function getReturnableLines(orderId: number): Promise<ReturnableLine[]> {
  const [bfmrLinks, commitmentLinks, returns, order] = await Promise.all([
    prisma.orderBfmrLink.findMany({
      where: { orderId },
      select: {
        id: true, quantity: true, trackingNumber: true,
        reservation: { select: { itemName: true, dealTitle: true } },
      },
      orderBy: { id: 'asc' },
    }),
    prisma.orderCommitmentLink.findMany({
      where: { orderId },
      select: { id: true, quantity: true, commitment: { select: { dealTitle: true } } },
      orderBy: { id: 'asc' },
    }),
    prisma.orderReturn.findMany({
      where: { orderId, status: { not: 'cancelled' } },
      select: { bfmrLinkId: true, commitmentLinkId: true, quantity: true },
    }),
    prisma.order.findUnique({
      where: { id: orderId },
      select: { itemDescription: true, trackingNumbers: true },
    }),
  ]);

  const returnedFor = (line: LineKeyed) =>
    returns.filter(r => sameLine(r, line)).reduce((s, r) => s + r.quantity, 0);

  const lines: ReturnableLine[] = [
    ...bfmrLinks.map(l => {
      const key = { bfmrLinkId: l.id, commitmentLinkId: null };
      return {
        key: `bfmr:${l.id}`,
        ...key,
        itemName: l.reservation.itemName || l.reservation.dealTitle || `Reservation link #${l.id}`,
        trackingNumber: l.trackingNumber,
        quantity: l.quantity,
        returnedQuantity: returnedFor(key),
      };
    }),
    ...commitmentLinks.map(l => {
      const key = { bfmrLinkId: null, commitmentLinkId: l.id };
      return {
        key: `commit:${l.id}`,
        ...key,
        itemName: l.commitment.dealTitle || `Commitment link #${l.id}`,
        trackingNumber: null,
        quantity: l.quantity,
        returnedQuantity: returnedFor(key),
      };
    }),
  ];

  if (lines.length === 0) {
    const key = { bfmrLinkId: null, commitmentLinkId: null };
    lines.push({
      key: 'order',
      ...key,
      itemName: order?.itemDescription || `Order #${orderId}`,
      trackingNumber: (order?.trackingNumbers ?? '').split(',')[0]?.trim() || null,
      // No line data to go on — one unit, unless returns already exceed that.
      quantity: Math.max(1, returnedFor(key)),
      returnedQuantity: returnedFor(key),
    });
  }
  return lines;
}

/** Units returned per line, keyed as "bfmr:<id>" / "commit:<id>" / "order". */
export async function returnedUnitsByLine(orderId: number): Promise<Map<string, number>> {
  const [returns, order] = await Promise.all([
    prisma.orderReturn.findMany({
      where: { orderId, status: { not: 'cancelled' } },
      select: {
        bfmrLinkId: true, commitmentLinkId: true, quantity: true, source: true,
        status: true, refundAmount: true, returnTracking: true, notes: true, receivedAt: true, refundedAt: true,
      },
    }),
    prisma.order.findUnique({ where: { id: orderId }, select: { returnedCost: true } }),
  ]);
  // A row the Buying Group sync recorded and nobody has touched, on an order whose cost basis does not
  // include it yet (the sync never recalculates money), is not counted: otherwise a later reprice or
  // order-form save would drop the sale price while returnedCost stays put. Once a person edits the row
  // or recalculates the order's returns, cost and price both include it.
  const pendingSync = (r: (typeof returns)[number]) =>
    r.source === 'bg' && (order?.returnedCost ?? 0) === 0 && isUntouchedSyncRow(r);
  const m = new Map<string, number>();
  for (const r of returns) {
    if (pendingSync(r)) continue;
    const key = lineKeyOf(r);
    m.set(key, (m.get(key) ?? 0) + r.quantity);
  }
  return m;
}

/**
 * Cost basis removed from the order by its returns.
 *
 * Per unit: the real refund when one has posted, otherwise the order's own
 * per-unit cost (total spend / total units), so a return that's still in
 * flight already stops the returned units from inflating the cost basis —
 * that's what "purchase price should correspond to the 2-remaining-of-3
 * reality" means. `rejected` units are the exception: the group sent them
 * back, but no retailer return has been opened, so the money genuinely is
 * still out the door and they keep their full cost.
 */
export async function recalcReturnedCost(orderId: number): Promise<number> {
  const [order, returns, lines] = await Promise.all([
    prisma.order.findUnique({
      where: { id: orderId },
      select: { cost: true, shippingCost: true, insuranceCost: true, locked: true },
    }),
    prisma.orderReturn.findMany({ where: { orderId, status: { not: 'cancelled' } }, orderBy: { id: 'asc' } }),
    getReturnableLines(orderId),
  ]);
  if (!order) return 0;

  const totalUnits = Math.max(1, lines.reduce((s, l) => s + l.quantity, 0));
  const perUnitCost = (order.cost + order.shippingCost + order.insuranceCost) / totalUnits;

  const rounded = returnedCostFor(clampReturnsToLines(returns, lines), perUnitCost);
  // No `locked: false` guard, same reasoning as recalcBfmrSalePrice
  // (lib/bfmrSalePrice.ts): only called from deliberate return-recording
  // actions via recalcAfterReturnChange, never routine background sync --
  // the lock must not block the correction a return itself is supposed
  // to trigger. Same order-832 case: purchase price stayed frozen at its
  // pre-return value after the order had already been locked (paid).
  await prisma.order.updateMany({
    where: { id: orderId },
    data: { returnedCost: rounded },
  });
  return rounded;
}

/**
 * Full recompute after any change to an order's returns: cost basis, then the
 * group sale price (which nets out returned units per link).
 */
/** Order-level returns (an Amazon return email names only the order) move onto the order's one link line. */
async function placeOrderLevelReturns(orderId: number) {
  const target = soleLinkLine(await getReturnableLines(orderId));
  if (!target) return;
  await prisma.orderReturn.updateMany({ where: { orderId, bfmrLinkId: null, commitmentLinkId: null }, data: target });
}

export async function recalcAfterReturnChange(orderId: number) {
  await placeOrderLevelReturns(orderId);
  const returnedCost = await recalcReturnedCost(orderId);
  // Costco takes its Executive reward back on returned units. Lazy for the same reason as below.
  await (await import('@/lib/memberRewardSync')).syncMemberReward(orderId);
  // Imported lazily: both sale-price modules import prisma and each other's
  // sibling helpers; a static import here would make lib/orderReturns a
  // dependency of them in turn.
  const [{ recalcBfmrSalePrice }, { recalcSalePrice }] = await Promise.all([
    import('@/lib/bfmrSalePrice'),
    import('@/lib/commitmentSalePrice'),
  ]);
  const [bfmrCount, commitCount] = await Promise.all([
    prisma.orderBfmrLink.count({ where: { orderId } }),
    prisma.orderCommitmentLink.count({ where: { orderId } }),
  ]);
  if (bfmrCount > 0) await recalcBfmrSalePrice(orderId);
  if (commitCount > 0) await recalcSalePrice(orderId);
  // Unlinked order: neither sale-price recalc runs, so a manually-entered
  // salePrice would survive its own units being returned and get counted as
  // revenue that never arrived — on top of returnedCost already crediting the
  // refund on the cost side. The retired whole-order flow overwrote salePrice
  // for exactly this reason; zero it instead, since returnedCost now carries
  // the money. Deleting the return does not restore the old figure.
  // A BigSky-linked order is repriced from its links instead, net of the
  // returned units (per-unit sale × units returned off), so the price follows
  // its returns both ways. A price BigSky does not own (typed by the user,
  // paid, locked) falls to the rule above, counting the BigSky units.
  if (bfmrCount === 0 && commitCount === 0) {
    const bigSkyLinks = await prisma.orderBigSkyLink.count({ where: { orderId } });
    const bigSkyPrice = bigSkyLinks > 0
      ? await (await import('@/lib/bigskySalePriceRecalc')).recalcBigSkySalePrice(orderId, { respectLock: true })
      : null;
    if (bigSkyPrice && (!bigSkyPrice.skipped || bigSkyPrice.skipped === 'unchanged')) return returnedCost;
    const [returns, bigSky] = await Promise.all([
      prisma.orderReturn.findMany({ where: { orderId }, select: { quantity: true, status: true } }),
      prisma.orderBigSkyLink.findMany({ where: { orderId }, select: { quantity: true } }),
    ]);
    if (isFullyReturned(returns, bigSky.map(l => l.quantity))) {
      await prisma.order.updateMany({ where: { id: orderId, locked: false, salePrice: { not: 0 } }, data: { salePrice: 0 } });
    }
  }
  return returnedCost;
}

/**
 * Amazon's order-detail / "return & refund status" pages state a return in
 * plain English: "Return started", "Return requested for 1 of 3 items",
 * "Refund issued", "Return requested on: Aug 3, 2026".
 *
 * This maps that text onto (status, quantity, of) so the sidecar scraper can
 * feed OrderReturn rows later. DESIGNED FOR, NOT YET WIRED — nothing calls
 * this in production yet; it exists so adding the scrape is a caller change,
 * not a schema change. Self-check lives in the demo block at the bottom.
 */
export function mapAmazonReturnStatus(text: string): {
  status: ReturnStatus | null;
  quantity: number | null;
  of: number | null;
} {
  const t = text.toLowerCase();
  // "for 1 of 3 items" — Amazon is quantity-aware too, which is exactly the
  // granularity the OrderReturn rows need.
  const qty = /\b(\d+)\s+of\s+(\d+)\b/.exec(t);
  const quantity = qty ? parseInt(qty[1], 10) : null;
  const of = qty ? parseInt(qty[2], 10) : null;

  // Order matters: the more specific/terminal phrasings win over the generic
  // "return started"/"return requested" that Amazon keeps showing alongside.
  let status: ReturnStatus | null = null;
  if (/refund (issued|completed|processed)|refunded/.test(t)) status = 'refunded';
  else if (/(return|item)\s+(was\s+)?(rejected|denied|not eligible|declined)/.test(t)) status = 'rejected';
  else if (/(return )?received|delivered to (the )?(seller|amazon)|item received/.test(t)) status = 'received';
  else if (/in transit|on (its|the) way|shipped|picked up|dropped off/.test(t)) status = 'in_transit';
  else if (/return (started|requested|initiated)|return label/.test(t)) status = 'requested';

  return { status, quantity, of };
}
