import { withBooks } from '@/lib/books/api';
import { getGoLive, todayLA } from '@/lib/books/service';
import { listOpenShortfalls, darkbloomView } from '@/lib/books/bank/payouts';
import { loadPayoutOrders, loadBfmrPaid, loadGroupPayments } from '@/lib/books/bank/payoutOrders';
import { paidMismatches } from '@/lib/books/bank/paidCheck';
import { unchargedView } from '@/lib/books/bank/unchargedOrders';
import { loadCancelledCharges } from '@/lib/books/bank/cancelRefundLoad';
import { findCancelledNoRefund } from '@/lib/books/bank/cancelRefund';
import { agingByBuyer } from '@/lib/books/payoutReview';
import { bfmrEmailMismatches } from '@/lib/groupPaymentDay';
import { prisma } from '@/lib/db';
import { KNOWN_SHORTFALL } from '@/lib/books/orderPostings';

/**
 * The Shortfalls tab: open deposit shortfalls, paid orders waiting more than 21 days for a deposit (by buyer), the
 * payouts the sync already knew were short (list only), and BFMR payment emails that disagree with the tracker's own figure (report only), and the Darkbloom balance against payouts received by month.
 */
export async function GET() {
  return withBooks(async userId => {
    const goLive = await getGoLive(userId);
    const { all } = await loadPayoutOrders(userId);
    const brief = (o: (typeof all)[number]) => ({ orderId: o.orderId, orderNumber: o.orderNumber, platform: o.platform, item: o.itemDescription, buyer: o.buyerName, paidDay: o.paidDay, paidCents: o.paidCents, openCents: o.openCents });
    const names = new Map(all.map(o => [o.buyerId, o.buyerName]));
    const emailRows = await prisma.groupPayment.findMany({ where: { userId, group: 'bfmr' }, include: { orders: true } });
    const bfmrEmail = bfmrEmailMismatches(
      emailRows.map(r => ({ id: r.id, group: r.group, ref: `${r.group}:${r.externalRef}`, paidDay: r.paidDate, amountCents: r.amountCents, orders: r.orders.map(o => ({ orderId: o.orderId, cents: o.amountCents })) })),
      (await loadBfmrPaid(userId)).batches, todayLA());
    const mism = paidMismatches(await loadGroupPayments(userId), all, todayLA());
    const known = new Map(all.map(o => [o.orderId, o]));
    const rest = mism.map(m => m.orderId).filter(id => !known.has(id));
    const extra = new Map((rest.length ? await prisma.order.findMany({ where: { userId, id: { in: rest } }, select: { id: true, orderNumber: true, platform: true, itemDescription: true, buyer: { select: { name: true } } } }) : []).map(o => [o.id, o]));
    const paidCheck = mism.map(m => {
      const a = known.get(m.orderId), b = extra.get(m.orderId);
      return { ...m, orderNumber: a?.orderNumber ?? b?.orderNumber ?? null, platform: a?.platform ?? b?.platform ?? null, item: a?.itemDescription ?? b?.itemDescription ?? null, buyer: a ? a.buyerName : b?.buyer?.name ?? null };
    });
    const cancelled = (await loadCancelledCharges(userId)).filter(c => c.orderDay >= goLive);
    const info = new Map(cancelled.map(c => [c.orderId, c]));
    const cancelledNoRefund = findCancelledNoRefund(cancelled, todayLA()).map(r => ({ ...r, orderNumber: info.get(r.orderId)?.orderNumber ?? null, platform: info.get(r.orderId)?.platform ?? '' }));
    return Response.json({
      deposits: await listOpenShortfalls(userId),
      aging: agingByBuyer(all.filter(o => !o.preFeed), todayLA()).map(g => ({ ...g, buyer: names.get(g.buyerId) ?? null })),
      agingPreFeed: agingByBuyer(all.filter(o => o.preFeed), todayLA()).map(g => ({ ...g, buyer: names.get(g.buyerId) ?? null })),
      known: all.filter(o => o.finalPay && o.saleCents > o.paidCents).map(o => ({ ...brief(o), saleCents: o.saleCents, shortCents: o.saleCents - o.paidCents, memo: KNOWN_SHORTFALL })),
      uncharged: await unchargedView(userId, goLive),
      cancelledNoRefund,
      bfmrEmail,
      paidCheck,
      darkbloom: await darkbloomView(userId, goLive),
    });
  });
}
