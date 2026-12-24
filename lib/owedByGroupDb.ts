import { prisma } from './db';
import { paymentStatus } from './paymentStatus';
import { loadDeliveryVsReceived } from './deliveryVsReceivedDb';
import { deliveryDisplay } from './deliveryVsReceived';
import { allGiftCardsSubmitted } from './orderDisplayStatus';
import { owedByGroup, type OwedByGroup, type OwedOrder } from './owedByGroup';

/** The owed table plus whether the carrier/receipt lookup failed (then every pending order sits under "In transit"). */
export type OwedResponse = OwedByGroup & { deliveryUnread: boolean };

/** Every open order of one user (null = the single-user setup), grouped. Never waits on Bloom Ledger. */
export async function loadOwedByGroup(userId: number | null, now: Date = new Date()): Promise<OwedResponse> {
  const rows = await prisma.order.findMany({
    // Paid (synced), lost and cancelled orders can never be owed, so they are not even read.
    where: { ...(userId ? { userId } : { userId: null }), ignoredByRule: false, cancelled: false, lost: false, salePriceSynced: false, paidBy: null },
    select: {
      id: true, lost: true, cancelled: true, salePriceSynced: true, salePrice: true, bgPaidAmount: true, bgClaimPaidAmount: true, bgExpectedPayout: true,
      bgCredited: true, bgShortPaid: true, bfmrStatus: true, bfmrReceived: true, bgPaidAt: true, overdueAt: true, trackingNumbers: true, orderDate: true,
      blockedAddressPattern: true,
      buyer: { select: { name: true } },
      returns: { select: { status: true, quantity: true } },
      commitmentLinks: { select: { quantity: true } },
      bfmrLinks: { select: { quantity: true } },
      giftCards: { select: { ccSubmittedAt: true, ccGiftCardId: true } },
    },
  });
  const asInput = (o: (typeof rows)[number]) => ({ ...o, overdueAt: o.overdueAt ? o.overdueAt.toISOString() : null });
  // Delivery facts only matter for the pending ones (received / delivered / in transit).
  const pending = rows.filter(o => paymentStatus(asInput(o)) === 'pending');
  let deliveryUnread = false;
  const delivery = await loadDeliveryVsReceived(userId ?? null, pending).catch(() => { deliveryUnread = pending.length > 0; return new Map(); });
  const orders: OwedOrder[] = rows.map(o => {
    // Submitting the cards is the delivery: CardCenter has them all ("Processed" on the Orders page), so they count as received.
    if (allGiftCardsSubmitted(o.giftCards)) return { ...asInput(o), delivery: { deliveredOk: true, receivedOk: true } };
    const d = deliveryDisplay(delivery.get(o.id), null, now);
    return { ...asInput(o), delivery: d ? { deliveredOk: d.deliveredOk, receivedOk: d.receivedOk } : null };
  });
  return { ...owedByGroup(orders), deliveryUnread };
}
