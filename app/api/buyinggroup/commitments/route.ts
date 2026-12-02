import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { isExpiryDayPast } from '@/lib/bgCommitmentLinkable';
import { bgPayoutTiers, reachableTier } from '@/lib/bgPayoutTiers';
import { underpaidByDelivery, paymentCheck, unitBreakdown, tierDueSoon, sortForAction } from '@/lib/bgPriorityWatch';
import { walmartLink } from '@/lib/bgWalmartLink';
import { carrierKey } from '@/lib/carrierQueue';
import { loadDeliveredAt, commitmentCarrierDelivery } from '@/lib/bgCommitmentDelivery';
import { tierMismatch, carrierScanLine } from '@/lib/bgTierMismatch';

export const dynamic = 'force-dynamic';

// List the user's synced commitments. Includes linked orders + assigned
// quantities so the page can show "assigned / committed" at a glance.
export async function GET() {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const rows = await prisma.buyingGroupCommitment.findMany({
    where: { userId: uid },
    orderBy: [{ status: 'asc' }, { expiryDay: 'asc' }],
    include: {
      orderLinks: {
        include: {
          order: { select: { id: true, orderNumber: true, platform: true, orderDate: true, trackingNumbers: true, cost: true, bgPaidAt: true } },
        },
      },
    },
  });

  // When the carrier delivered each linked tracking number (lib/carrierPage.ts), for the late-scan line.
  const deliveredAt = await loadDeliveredAt(uid, rows);

  const now = new Date();
  const commitments = rows.map(c => {
    // assigned = total quantity across all orderLinks. fulfilled is a
    // SUBSET of assigned (BG counts an orderLink as fulfilled once
    // they've received it; the link row stays in the DB). So the
    // truthful slot usage is just `assigned` — NOT `assigned + fulfilled`.
    // Open slots = count - assigned. In-transit = assigned - fulfilled.
    const assigned = c.orderLinks.reduce((s, l) => s + l.quantity, 0);
    const inTransit = Math.max(0, assigned - c.fulfilled);
    const open = Math.max(0, c.count - assigned);
    const overCommit = assigned > c.count;
    const remaining = open;
    // "Short" means the commitment has open slots and is still in a state
    // where we could fill them — covers both ACTIVE and PARTIALLY FULFILLED.
    // expiryDay is a calendar day (midnight UTC): open through the whole day.
    const isShort = (c.status === 'ACTIVE' || c.status === 'PARTIALLY FULFILLED') && remaining > 0 && !!c.expiryDay && !isExpiryDayPast(c.expiryDay, Date.now());
    // Tiered payouts (lib/bgPayoutTiers.ts): the faster tier an open commitment can still reach, and a
    // fulfilled one BG still pays below the tier it earned (only once the sync has alerted on it).
    const tiers = bgPayoutTiers(c.raw);
    const reach = c.status === 'ACTIVE' || c.status === 'PARTIALLY FULFILLED' ? reachableTier(tiers, c.commission, now) : null;
    // The last linked delivery is the one BG's fulfilled date waited on. Only known once every tracking number of
    // every linked order has a delivered date, so a partly known set never produces a late-scan line.
    const carrierDelivered = commitmentCarrierDelivery(c, deliveredAt);
    const owed = c.tierShortAt ? underpaidByDelivery(tiers, c.commission, carrierDelivered, c.fulfilledAt) : null;
    const isOpen = c.status === 'ACTIVE' || c.status === 'PARTIALLY FULFILLED';
    // Where each unit is: a link is delivered once the carrier delivered every tracking number on its order.
    const bd = unitBreakdown({
      count: c.count, fulfilled: c.fulfilled, open: isShort,
      links: c.orderLinks.map(l => {
        const nums = String(l.order.trackingNumbers ?? '').split(',').map(carrierKey).filter(Boolean);
        return { quantity: l.quantity, order: l.order, delivered: nums.length > 0 && nums.every(n => deliveredAt.has(n)) };
      }),
    });
    const unshipped = isOpen ? bd.unshipped : 0;
    // Delivered in time, was it paid, and at the tier it earned? Also covers every past commitment (the "Payment issues" list).
    const pay = paymentCheck({
      tiers, commission: c.commission, units: Math.min(assigned, c.count), carrierDeliveredAt: carrierDelivered, fulfilledAt: c.fulfilledAt,
      links: c.orderLinks.map(l => ({ quantity: l.quantity, paidAt: l.order.bgPaidAt })), now,
    });
    // The soonest date something can still be done about a short or unshipped commitment: a tier deadline or the expiry day.
    const needsAction = isShort || unshipped > 0;
    const upcoming = [...tiers.filter(t => !t.isLabel).map(t => t.deliverBy.getTime()), ...(c.expiryDay ? [c.expiryDay.getTime()] : [])].filter(t => t >= now.getTime());
    const actionBy = needsAction && upcoming.length ? new Date(Math.min(...upcoming)).toISOString() : null;
    const walmart = walmartLink(c.raw, c.dealTitle);
    const mm = carrierDelivered && c.fulfilledAt ? tierMismatch({ tiers, deliveredAt: carrierDelivered, scannedAt: c.fulfilledAt, paidCommission: c.commission }) : null;
    const carrierLine = mm?.late && carrierDelivered && c.fulfilledAt ? carrierScanLine(carrierDelivered, c.fulfilledAt) : null;
    return {
      id: c.id,
      commitmentId: c.commitmentId,
      dealId: c.dealId,
      dealTitle: c.dealTitle,
      itemImage: c.itemImage,
      count: c.count,
      fulfilled: c.fulfilled,
      assigned,
      inTransit,
      open,
      overCommit,
      remaining,
      isShort,
      units: bd,
      unshipped,
      unshippedUrgent: unshipped > 0 && tierDueSoon(tiers, now),
      needsAction,
      actionBy,
      walmartUrl: walmart.url,
      walmartSource: walmart.source,
      expiryDay: c.expiryDay?.toISOString() ?? null,
      price: c.price,
      commission: c.commission,
      total: c.total,
      status: c.status,
      tier: reach && {
        label: reach.label,
        unit: reach.price + reach.commission,
        deliverBy: reach.deliverBy.toISOString(),
        extra: (reach.commission - c.commission) * Math.max(0, c.count - c.fulfilled),
      },
      tierShort: owed && {
        label: owed.label,
        unit: owed.price + owed.commission,
        short: (owed.commission - c.commission) * c.fulfilled,
      },
      payment: pay && {
        state: pay.state,
        tier: pay.tier.label,
        deliveredOn: pay.deliveredAt.toISOString().slice(0, 10),
        disputeOn: pay.disputeOn.toISOString().slice(0, 10),
        disputeDue: pay.disputeDue,
        issue: pay.issue,
        owed: pay.owed,
      },
      carrierLine,
      lastSyncedAt: c.lastSyncedAt.toISOString(),
      orderLinks: c.orderLinks.map(l => ({
        id: l.id,
        quantity: l.quantity,
        order: l.order,
      })),
    };
  });

  return Response.json({ commitments: sortForAction(commitments) });
}
