import { isGiftCardDescription } from '@/lib/cardCenterDefault';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { isGiftCardOcrEnabled } from '@/lib/giftCardOcr';
import { notFound } from 'next/navigation';
import OrderDetailShell from '@/components/OrderDetailShell';
import OrderAttachments from '@/components/OrderAttachments';
import EgiftLink from '@/components/EgiftLink';
import MgcpLinks from '@/components/MgcpLinks';
import GiftCards from '@/components/GiftCards';
import CostcoReceiptLinker from '@/components/CostcoReceiptLinker';
import ReturnPanel from '@/components/ReturnPanel';
import BgCommitmentLinker from '@/components/BgCommitmentLinker';
import BigSkyCommitmentLinker from '@/components/BigSkyCommitmentLinker';
import BfmrReservationLinker from '@/components/BfmrReservationLinker';
import GroupActivity from '@/components/GroupActivity';
import PaymentInfo from '@/components/PaymentInfo';
import OrderCommissions from '@/components/OrderCommissions';
import OrderBankHistory from '@/components/OrderBankHistory';
import QuarantineBanner from '@/components/QuarantineBanner';
import DarkbloomPurchaseBar from '@/components/DarkbloomPurchaseBar';
import BelowCostBanner from '@/components/BelowCostBanner';
import { merchantUrl } from '@/lib/merchantUrl';
import { loadPendingLookups } from '@/lib/pendingLookupsDb';
import { loadDeliveryVsReceived } from '@/lib/deliveryVsReceivedDb';
import { deliveryDisplay, expectedOf } from '@/lib/deliveryVsReceived';
import BgClaimNote from '@/components/BgClaimNote';
import BgDisputeNote from '@/components/BgDisputeNote';
import { orderTrackingDue } from '@/lib/bgTrackingDue';

export const dynamic = 'force-dynamic';


export default async function EditOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ from?: string }> }) {
  const [{ id }, { from }] = await Promise.all([params, searchParams]);
  const order = await prisma.order.findUnique({ where: { id: parseInt(id) }, include: { buyer: { select: { name: true } }, giftCards: { select: { value: true, ccSubmittedAt: true, ccGiftCardId: true } }, commissions: { select: { amountCents: true } } } });
  if (!order) notFound();
  const isCardCenter = /cardcenter/i.test(order.buyer?.name ?? '');
  // Codes show on any order that has gift cards, whoever the buyer is.
  const hasGiftCards = isCardCenter || order.giftCards.length > 0 || isGiftCardDescription(order.itemDescription);
  const isBuyingGroup = /buying\s*group/i.test(order.buyer?.name ?? '');
  const isBfmr = /bfmr/i.test(order.buyer?.name ?? '');
  const isBigSky = /big\s*sky/i.test(order.buyer?.name ?? '');
  const rejectedItems = order.bfmrRejectedItems ? JSON.parse(order.bfmrRejectedItems) as { name: string; reason: string }[] : null;

  const pendingLookup = (await loadPendingLookups(order.userId, [order])).get(order.id) ?? null;
  const delivery = deliveryDisplay((await loadDeliveryVsReceived(order.userId, [order]).catch(() => new Map())).get(order.id), expectedOf(order));
  const url = merchantUrl(order.platform, order.orderNumber, order.sourceUrl);
  const trackingDue = isBuyingGroup && !order.cancelled
    ? orderTrackingDue((await prisma.orderCommitmentLink.findMany({ where: { orderId: order.id }, select: { commitment: { select: { trackingDueAt: true, trackingLinkState: true, status: true } } } })), order.trackingSubmittedToBg)
    : null;

  return (
    <div className="space-y-6">
      {order.blockedAddressPattern && (
        <QuarantineBanner orderId={order.id} pattern={order.blockedAddressPattern} />
      )}
      {order.belowCostAlert && !order.cancelled && (
        <BelowCostBanner orderId={order.id} text={order.belowCostAlert} />
      )}
      {trackingDue && (
        <div className={`rounded-lg px-4 py-3 border ${trackingDue.urgent ? 'bg-red-950/40 border-red-800' : 'bg-gray-900 border-gray-700'}`}>
          <p className={`text-sm ${trackingDue.urgent ? 'text-red-300' : 'text-gray-300'}`}>{trackingDue.detail}{trackingDue.passed && !trackingDue.linked ? ' (deadline passed)' : ''}</p>
        </div>
      )}
      {order.cancelled && (
        <div className="bg-gray-900 border border-gray-700 rounded-lg px-4 py-3">
          <p className="text-sm text-gray-400">This order has been cancelled.</p>
        </div>
      )}
      {order.locked && !order.cancelled && (
        <div className="bg-amber-950/40 border border-amber-800 rounded-lg px-4 py-3">
          <p className="text-sm text-amber-300">This order is locked. Unlock it to make changes.</p>
        </div>
      )}
      {rejectedItems && rejectedItems.length > 0 && (
        <div className="bg-red-950/40 border border-red-800 rounded-lg p-4 space-y-1">
          <p className="text-sm font-medium text-red-300">⚠ BFMR Rejected Items</p>
          {rejectedItems.map((item, i) => (
            <p key={i} className="text-xs text-red-400">{item.name}: {item.reason}</p>
          ))}
        </div>
      )}
      {/* Always rendered: recording a partial return (N of M units on a line)
          has to be reachable BEFORE anything has flagged the order as a
          return, which is why order 832's returned unit had nowhere to go. */}
      <DarkbloomPurchaseBar order={{ id: order.id, darkbloomCategory: order.darkbloomCategory, bloomEntryId: order.bloomEntryId, bloomPushNote: order.bloomPushNote, buyerId: order.buyerId }} />
      <ReturnPanel orderId={order.id} locked={order.locked} />
      <OrderDetailShell
        returnTo={from}
        orderId={order.id}
        locked={order.locked}
        cancelled={order.cancelled}
        platform={order.platform}
        merchantUrl={url}
        pendingLookup={pendingLookup}
        delivery={delivery}
        titleDescription={order.itemDescription || `Order #${order.id}`}
        initialData={{
          ...order,
          orderDate: order.orderDate.toISOString(),
          salePriceSynced: order.salePriceSynced,
          overdueAt: order.overdueAt?.toISOString() ?? null,
          deliveryDeadline: order.deliveryDeadline?.toISOString() ?? null,
          lost: order.lost,
          insuranceCost: order.insuranceCost,
          groupReferenceId: order.groupReferenceId ?? null,
          trackingValues: order.trackingValues ?? null,
          updatedAt: order.updatedAt.toISOString(),
          giftCards: order.giftCards.map(c => ({ value: c.value, ccSubmittedAt: c.ccSubmittedAt?.toISOString() ?? null })),
        }}
      />
      <OrderCommissions orderId={order.id} />
      <div className="border-t border-gray-800 pt-6 space-y-6">
        <OrderAttachments orderId={order.id} />
        {/* Costco eGift delivery links only exist for Costco gift-card orders. */}
        {hasGiftCards && order.platform.toLowerCase() === 'costco' && <EgiftLink orderId={order.id} />}
        {/* Gift card links, one per card. MyGiftCardsPlus ones are pasted here and scraped by the sidecar; the e-gift
            ones (Amazon, Uber, CashStar) come from their emails and are listed for Retry. */}
        {hasGiftCards && <MgcpLinks orderId={order.id} canAdd={order.platform.toLowerCase() === 'mgcp'} />}
        <CostcoReceiptLinker orderId={order.id} orderDate={order.orderDate.toISOString()} />
      </div>
      {hasGiftCards && (
        <div className="border-t border-gray-800 pt-6 space-y-3">
          {isGiftCardOcrEnabled() && (
            <Link href={`/orders/${order.id}/giftcard-ocr`} className="inline-block text-xs bg-gray-800 hover:bg-gray-700 text-white px-2 py-1 rounded transition-colors">
              Read card photos
            </Link>
          )}
          <GiftCards orderId={order.id} />
        </div>
      )}
      {isBuyingGroup && <BgCommitmentLinker orderId={order.id} itemDescription={order.itemDescription} />}
      {isBigSky && <BigSkyCommitmentLinker orderId={order.id} itemDescription={order.itemDescription} />}
      {isBfmr && <BfmrReservationLinker orderId={order.id} trackingNumbers={order.trackingNumbers} itemDescription={order.itemDescription} />}
      <GroupActivity orderId={order.id} />
      <PaymentInfo orderId={order.id} />
      {isBuyingGroup && <BgClaimNote orderId={order.id} />}
      {isBuyingGroup && <BgDisputeNote orderId={order.id} />}
      {order.userId != null && <OrderBankHistory orderId={order.id} userId={order.userId} orderTotalCents={Math.round((order.cost + order.shippingCost + order.insuranceCost) * 100)} />}
    </div>
  );
}
