import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { getSessionUserId } from '@/lib/auth';
import { getPaymentDetail } from '@/lib/cardcenter';
import { NextRequest } from 'next/server';

// Fetch a CardCenter payment and distribute paid amounts across orders
// by matching listing.id → GiftCard.ccGiftCardId → Order.bgPaidAmount
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    scheduleBooksReconcile(userId);
    const uid = userId ?? null;
    const { paymentId } = await req.json() as { paymentId: string };
    if (!paymentId) return Response.json({ error: 'Missing paymentId' }, { status: 400 });

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(uid, 'cc_email'),
      getSetting(uid, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured' }, { status: 400 });
    }

    const payment = await getPaymentDetail({ userId: uid, email: emailSetting.value, password: passwordSetting.value }, paymentId);

    const listings = payment.listings ?? [];
    if (listings.length === 0) {
      return Response.json({ matched: 0, message: 'No listings in payment' });
    }

    // Build map of listing.id (= ccGiftCardId) → amount paid
    const amountByCardId = new Map<string, number>();
    for (const l of listings) {
      amountByCardId.set(String(l.listing.id), l.amount);
    }

    // Find our gift cards that match
    const giftCards = await prisma.giftCard.findMany({
      where: {
        ccGiftCardId: { in: Array.from(amountByCardId.keys()) },
        order: { userId: uid },
      },
      select: { id: true, ccGiftCardId: true, orderId: true },
    });

    if (giftCards.length === 0) {
      return Response.json({ matched: 0, message: 'No matching gift cards found — ensure CC IDs are set on gift cards' });
    }

    // Sum amounts per order
    const amountByOrderId = new Map<number, number>();
    for (const gc of giftCards) {
      if (!gc.ccGiftCardId) continue;
      const amount = amountByCardId.get(gc.ccGiftCardId) ?? 0;
      amountByOrderId.set(gc.orderId, (amountByOrderId.get(gc.orderId) ?? 0) + amount);
    }

    // CC sends receivedOn as bare "YYYY-MM-DD"; anchor at noon UTC so it
    // doesn't render as the previous day in US timezones.
    const overdueAt = payment.receivedOn ? new Date(`${payment.receivedOn}T12:00:00Z`) : null;

    // Update bgPaidAmount, groupReferenceId, and overdueAt on each matched order
    await Promise.all(
      Array.from(amountByOrderId.entries()).map(([orderId, amount]) =>
        prisma.order.updateMany({
          where: { id: orderId, locked: false },
          data: {
            bgPaidAmount: amount,
            groupReferenceId: payment.name,
            ...(overdueAt ? { overdueAt } : {}),
          },
        })
      )
    );

    return Response.json({ matched: amountByOrderId.size, total: payment.amount });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/sync-payment/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
