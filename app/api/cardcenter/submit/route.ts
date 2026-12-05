import { dropReconciled } from '@/lib/ccReconciledDb';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { submitCards } from '@/lib/cardcenter';
import { autoSendImages } from '@/lib/cardcenterImages';
import { splitReview } from '@/lib/giftCardReview';
import { NextRequest } from 'next/server';
import { matchBySuffix } from '@/lib/ccCodeMatch';

export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    const { orderId } = await req.json() as { orderId: number };

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(userId, 'cc_email'),
      getSetting(userId, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured in Settings' }, { status: 400 });
    }

    const cards = await prisma.giftCard.findMany({ where: { orderId, order: { userId } }, orderBy: { createdAt: 'asc' } });
    if (!cards.length) return Response.json({ error: 'No gift cards on this order' }, { status: 400 });

    // eGift cards that still need a person to set merchant/value are held back:
    // they carry value 0 and must not be sent to CardCenter as if complete.
    const { ok: unsubmitted, held: heldForReview } = splitReview(cards.filter(c => !c.ccSubmittedAt));
    if (!unsubmitted.length) {
      if (heldForReview.length) {
        return Response.json({ error: 'Card needs review: set its merchant and value first', heldForReview: heldForReview.length }, { status: 409 });
      }
      return Response.json({ submitted: 0, duplicate: 0, failed: 0, alreadyDone: true });
    }

    const result = await submitCards({ userId, email: emailSetting.value, password: passwordSetting.value }, unsubmitted.map(c => ({
      id: c.id,
      code: c.cardNumber,
      merchant: c.merchant,
      value: c.value,
      ccReservationId: c.ccReservationId,
    })));

    const doneIds = [...result.submitted, ...result.duplicate];
    if (doneIds.length) {
      await prisma.giftCard.updateMany({
        where: { id: { in: doneIds } },
        data: { ccSubmittedAt: new Date() },
      });
    }

    // Populate ccGiftCardId + ccPurchasePrice by matching card code suffix
    // from submission detail. Persisting the per-card payout lets us show
    // it on the order's gift-card row without re-hitting the CardCenter API.
    if (result.ccGiftCardIds?.length) {
      // Only a code that fits exactly one card (and one entry) is matched; the
      // rest stay unmatched rather than sharing a CardCenter id.
      const { matches: idMatches, ambiguous } = matchBySuffix(unsubmitted, result.ccGiftCardIds, sc => sc.code);
      for (const a of ambiguous) {
        console.warn(`[cardcenter/submit] ambiguous code suffix for CC card ${a.sub.ccGiftCardId}: ${a.cards.length} local cards fit, left unmatched`);
      }
      for (const { card, sub: match } of idMatches) {
        await prisma.giftCard.update({
          where: { id: card.id },
          data: {
            ccGiftCardId: match.ccGiftCardId,
            ccPurchasePrice: match.purchasePrice ?? null,
          },
        });
      }
      if (idMatches.length) await dropReconciled(userId);
      const firstReceivedOn = result.ccGiftCardIds[0]?.paymentReceivedOn;
      const orderUpdate: Record<string, unknown> = {};
      // CC sends bare "YYYY-MM-DD" — anchor at noon UTC so the date
      // doesn't slide back a day in US timezones.
      if (firstReceivedOn) orderUpdate.overdueAt = new Date(`${firstReceivedOn}T12:00:00Z`);
      if (result.paymentName) orderUpdate.groupReferenceId = result.paymentName;
      // result.salePrice is the sum of cards submitted in *this* call.
      // When the user submits cards one at a time, the previous call already
      // wrote a salePrice for the first card — replacing it here would lose
      // that. If the order has prior CardCenter submissions, add to the
      // existing salePrice instead.
      if (result.salePrice) {
        const hadPriorSubmissions = cards.some(c => c.ccSubmittedAt != null);
        if (hadPriorSubmissions) {
          const o = await prisma.order.findUnique({ where: { id: orderId }, select: { salePrice: true } });
          orderUpdate.salePrice = (o?.salePrice ?? 0) + result.salePrice;
        } else {
          orderUpdate.salePrice = result.salePrice;
        }
      }
      if (Object.keys(orderUpdate).length) {
        await prisma.order.updateMany({ where: { id: orderId, locked: false }, data: orderUpdate });
      }
    }

    // Photos go after the submit is fully recorded; autoSendImages never throws,
    // so an image problem can't fail or undo the submit.
    const images = result.submitted.length
      ? await autoSendImages(userId, { userId, email: emailSetting.value, password: passwordSetting.value }, result.submitted)
      : undefined;

    return Response.json({
      images,
      submitted: result.submitted.length,
      duplicate: result.duplicate.length,
      failed: result.failed.length,
      rawError: result.rawError,
      heldForReview: heldForReview.length,
    });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/submit/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
