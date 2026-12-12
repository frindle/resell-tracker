import { prisma } from '@/lib/db';
import { recalcSalePrice } from '@/lib/commitmentSalePrice';
import { recalcBigSkySalePrice } from '@/lib/bigskySalePriceRecalc';
import { recalcBfmrSalePrice } from '@/lib/bfmrSalePrice';
import { expectedLinkValue } from '@/lib/bfmrLinkValue';
import { syncOrderFromLinks } from '@/lib/linkedItemsSync';
import { matchOrdersWith, type MatchRunResult, type MatchStore } from '@/lib/commitmentMatchCore';
import { refreshDeadline } from '@/lib/deliveryDeadlineDb';
import { pushBfmrOrderNumber } from '@/lib/bfmrOrderNumberPush';
import { autoPushBlock } from '@/lib/bfmrAutoPushGate';
import { orderAsins, bfmrModelNumber } from '@/lib/commitmentMatchIds';

// Runs lib/commitmentMatch.ts for orders the current import CREATED, or whose
// placeholder name ("Apple (2 items)") the import just replaced with the real
// one (the caller passes only those: an order that merely changed in a full
// sync, or a personal buy that was already there, is never linked here). It
// only ever ADDS a link, and only when exactly one open reservation or
// commitment fits the order's item, buyer, price-derived units and date. An order that already has any link is left
// alone, except a link to a BG commitment that BG voided: it holds no units, so the order is matched again (a
// new commitment on the same deal may be newer than the order) and the voided link is dropped when the new
// one is written. A BFMR reservation, BG commitment or BigSky commitment the person
// unlinked on purpose (autoLinkDismissedAt) is not a candidate. The order's item
// name is never replaced from a link; a blank buyer is still filled the way a
// manual link does. Nothing here writes an address. Logs counts only. The
// result names the orders it could not place so the caller can alert on them.
// It logs one line per order: its id and why it was or was not linked.
export type { MatchRunResult };

/** A link to any BG commitment BG has not voided: the order counts as linked. */
export const LIVE_COMMITMENT = { commitment: { status: { not: 'VOIDED' } } };

export async function matchOrdersToCommitments(
  userId: number | null,
  createdOrderIds: readonly number[],
  quantities: ReadonlyMap<number, number> = new Map(), // real units per order id; absent = unknown
  nowMs: number = Date.now(),
  itemCounts: ReadonlyMap<number, number> = new Map(), // item count from a replaced placeholder name
  logLines = true, // one line per order (id and reason); a scheduled sweep logs only what changed
): Promise<MatchRunResult> {
  const store: MatchStore = {
    loadOrders: async ids => {
      const rows = await prisma.order.findMany({
        where: {
          id: { in: [...ids] }, userId, cancelled: false, locked: false, paidBy: null,
          bfmrLinks: { none: {} }, commitmentLinks: { none: LIVE_COMMITMENT }, bigSkyLinks: { none: {} },
        },
        select: {
          id: true, itemDescription: true, orderDate: true, subtotalAmount: true, cost: true, buyer: { select: { name: true } },
          packages: { select: { itemsJson: true } },
          commitmentLinks: { select: { commitment: { select: { dealId: true } } } }, // all voided (see the where)
        },
      });
      return rows.map(({ packages, commitmentLinks, ...o }) => ({
        ...o,
        identifiers: orderAsins(packages.map(p => p.itemsJson)),
        replacesDeals: commitmentLinks.map(l => l.commitment.dealId).filter((d): d is string => !!d),
      }));
    },
    loadCandidateRows: async () => {
      const [bfmr, bg, bigsky] = await Promise.all([
        prisma.bfmrReservation.findMany({
          where: { userId, autoLinkDismissedAt: null },
          select: { id: true, itemName: true, dealTitle: true, qty: true, status: true, retailPrice: true, dealId: true, itemId: true, orderLinks: { select: { quantity: true } } },
        }),
        prisma.buyingGroupCommitment.findMany({
          where: { userId, autoLinkDismissedAt: null },
          select: { id: true, dealId: true, dealTitle: true, count: true, status: true, expiryDay: true, createdDt: true, price: true, orderLinks: { select: { quantity: true } } },
        }),
        prisma.bigSkyCommitment.findMany({
          where: { userId, autoLinkDismissedAt: null },
          select: { id: true, dealId: true, itemUpc: true, itemName: true, commitmentAmount: true, fulfilled: true, status: true, dealExpiration: true, dealCreated: true, creationDate: true, dealPrice: true, orderLinks: { select: { quantity: true } } },
        }),
      ]);
      const sum = (l: { quantity: number }[]) => l.reduce((n, x) => n + x.quantity, 0);
      // The raw JSON (for the model number) is read only for rows still waiting for an order.
      const waiting = bfmr.filter(r => ['reserved', 'purchased'].includes(r.status.toLowerCase().trim())).map(r => r.id);
      const raws = new Map((await prisma.bfmrReservation.findMany({ where: { id: { in: waiting } }, select: { id: true, raw: true } })).map(r => [r.id, r.raw]));
      return {
        bfmr: bfmr.map(r => ({ ...r, linkCount: r.orderLinks.length, linkedQty: sum(r.orderLinks), modelNumber: bfmrModelNumber(raws.get(r.id)) })),
        bg: bg.map(c => ({ ...c, assignedQty: sum(c.orderLinks) })),
        bigsky: bigsky.map(c => ({ ...c, plannedQty: sum(c.orderLinks) })),
      };
    },
    link: async (c, orderId, quantity) => {
      // Links to commitments BG voided hold nothing; the new link takes their place. Dropped right after the
      // new link is written and before the recalc: the recalc owns the price, and a BG recalc after the drop
      // would reset bgExpectedPayout to 0.
      const dropVoided = async () => {
        const stale = await prisma.orderCommitmentLink.deleteMany({ where: { orderId, commitment: { status: 'VOIDED' } } });
        if (stale.count > 0) console.log(`[commitment-match] order ${orderId}: dropped ${stale.count} link(s) to voided BG commitments`);
      };
      if (c.group === 'BG') {
        await prisma.orderCommitmentLink.create({ data: { orderId, commitmentId: c.id, quantity } });
        await dropVoided();
        await recalcSalePrice(orderId);
      } else if (c.group === 'BigSky') {
        await prisma.orderBigSkyLink.create({ data: { orderId, commitmentId: c.id, quantity } });
        await dropVoided();
        await recalcBigSkySalePrice(orderId);
      } else {
        const r = await prisma.bfmrReservation.findUnique({ where: { id: c.id }, select: { qty: true, totalPayout: true } });
        if (!r) throw new Error('reservation gone');
        await prisma.orderBfmrLink.create({
          data: { orderId, reservationId: c.id, quantity, value: expectedLinkValue(r.totalPayout, r.qty, quantity) },
        });
        await dropVoided();
        await recalcBfmrSalePrice(orderId, { respectLock: true });
      }
      // The group's ship-by day, only when the order has none yet.
      await refreshDeadline(orderId);
      // keepItem: the order's own item name stays; only a blank buyer is filled.
      await syncOrderFromLinks(orderId, { keepItem: true });
    },
    // Send the order number to BFMR, like a manual link does. A failure is logged and recorded inside; the link stays.
    afterLinked: async (c, orderId, quantity) => {
      if (c.group !== 'BFMR' || userId == null) return;
      const [order, reservation] = await Promise.all([
        prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true, orderNumber: true } }),
        prisma.bfmrReservation.findFirst({ where: { id: c.id, userId } }),
      ]);
      if (!order || !reservation) return;
      const block = autoPushBlock(order.orderNumber, reservation.bfmrOrderId);
      if (block) { console.log(`[commitment-match] order ${orderId}: BFMR order number not pushed, ${block}`); return; }
      await pushBfmrOrderNumber({ uid: userId, order, reservation, linkQuantity: quantity, source: 'auto' });
    },
    unlink: async (c, orderId) => {
      if (c.group === 'BG') {
        await prisma.orderCommitmentLink.deleteMany({ where: { orderId, commitmentId: c.id } });
        await recalcSalePrice(orderId);
      } else if (c.group === 'BigSky') {
        await prisma.orderBigSkyLink.deleteMany({ where: { orderId, commitmentId: c.id } });
        await recalcBigSkySalePrice(orderId);
      } else {
        await prisma.orderBfmrLink.deleteMany({ where: { orderId, reservationId: c.id } });
        await recalcBfmrSalePrice(orderId, { respectLock: true });
      }
      await refreshDeadline(orderId);
    },
  };
  const result = await matchOrdersWith(store, createdOrderIds, quantities, nowMs, itemCounts);
  if (logLines) for (const l of result.lines) console.log(`[commitment-match] ${l}`);
  return result;
}
