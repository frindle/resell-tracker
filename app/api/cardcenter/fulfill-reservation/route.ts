import { dropReconciled } from '@/lib/ccReconciledDb';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { ccApiFetch, ccJson, findDuplicateCardCodes } from '@/lib/cardcenter';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { isReviewCard } from '@/lib/giftCardReview';
import { autoSendImages } from '@/lib/cardcenterImages';
import { offerFor, offerReservationId } from '@/lib/ccOffer';
import { NextRequest } from 'next/server';
import { matchBySuffix } from '@/lib/ccCodeMatch';

// POST /api/cardcenter/fulfill-reservation
// Body: { reservationId: number, cardIds: number[] }
// Submits card codes against an existing approved reservation.
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    const { reservationId, cardIds } = await req.json() as { reservationId: number; cardIds: number[] };

    if (!reservationId || !cardIds?.length) {
      return Response.json({ error: 'reservationId and cardIds are required' }, { status: 400 });
    }

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(userId, 'cc_email'),
      getSetting(userId, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured' }, { status: 400 });
    }

    const cards = await prisma.giftCard.findMany({
      where: { id: { in: cardIds }, order: { userId } },
      select: { id: true, cardNumber: true, pin: true, orderId: true, ccSubmittedAt: true, codeSource: true },
    });
    if (cards.length !== cardIds.length) {
      return Response.json({ error: 'Invalid card IDs' }, { status: 403 });
    }
    if (cards.some(isReviewCard)) {
      return Response.json({ error: 'Card needs review: set its merchant and value first' }, { status: 409 });
    }

    const orderId = cards[0].orderId;
    const unsubmitted = cards.filter(c => !c.ccSubmittedAt);
    if (unsubmitted.length === 0) {
      return Response.json({ submitted: 0, skipped: cards.length, overdueAt: null });
    }
    const lockError = await requireOrderUnlocked(orderId, userId);
    if (lockError) return lockError;

    // Fetch reservation to get quantity cap
    const reservationRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Reservations/${reservationId}`);
    const reservationQuantity = reservationRes.ok
      ? ((await reservationRes.json() as { quantity?: number }).quantity ?? unsubmitted.length)
      : unsubmitted.length;

    const cardsToSubmit = unsubmitted.slice(0, reservationQuantity);

    // Reject duplicate card codes locally — CC would 400 the whole batch
    // with "Duplicate of <brand> entry redacted on line X". Nicer to say
    // it up front and reference the actual card IDs so the UI can highlight.
    const dup = findDuplicateCardCodes(cardsToSubmit);
    if (dup) {
      return Response.json({
        error: `Duplicate card codes: line ${dup.firstIndex + 1} and line ${dup.secondIndex + 1} have the same code. Fix or remove one before submitting.`,
        duplicateCardIds: dup.cardIds,
      }, { status: 400 });
    }

    // Only link the reservation to cards actually being submitted
    await prisma.giftCard.updateMany({
      where: { id: { in: cardsToSubmit.map(c => c.id) } },
      data: { ccReservationId: reservationId },
    });
    // CC's ParsedCards endpoint parses each line as `<code>,<pin>` (verified
    // against the CC web UI 2026-06-27). Space-separated rows get rejected
    // with "Valid <brand> code not found". Rows missing a PIN are rejected
    // with "Valid <brand> code and PIN not found".
    const codes = cardsToSubmit
      .map(c => c.pin ? `${c.cardNumber},${c.pin}` : c.cardNumber)
      .join('\n');
    const parseRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Reservations/${reservationId}/ParsedCards`, {
      method: 'POST',
      body: JSON.stringify({ text: codes }),
    });
    if (!parseRes.ok) {
      const text = await parseRes.text().catch(() => String(parseRes.status));
      // CC returns 400 with a JSON validation envelope when our code/PIN
      // doesn't match. Surface that to the client as a 400 (not 502) so
      // the UI can show the user-friendly "Valid <brand> code and PIN not
      // found" message without making it look like a server crash.
      const status = parseRes.status >= 400 && parseRes.status < 500 ? 400 : 502;
      return Response.json({ error: `ParsedCards failed: ${text}` }, { status });
    }
    type ParsedCard = { brand: unknown; value: unknown; code: string };
    type ParsedGroup = { brand: unknown; value: unknown; quantity: number; offers: Array<{ reservation: Record<string, unknown> }> };
    const parsed = await ccJson<{
      cards: Array<ParsedCard>;
      submission: { groups: Array<ParsedGroup>; sellerAgreement?: { agreement?: { id: string; date: string } } };
    }>(parseRes, `Reservations/${reservationId}/ParsedCards`);

    const firstOffer = offerFor(parsed.submission.groups[0]?.offers, reservationId);
    if (!firstOffer?.reservation) {
      return Response.json({ error: 'ParsedCards returned no reservation in offers' }, { status: 502 });
    }
    const seller = firstOffer.reservation.seller as { id: number; email: string };
    const acceptAgreement = parsed.submission.sellerAgreement?.agreement;
    let cardIdx = 0;
    const groups = parsed.submission.groups.map(g => {
      const cards = parsed.cards.slice(cardIdx, cardIdx + g.quantity);
      cardIdx += g.quantity;
      return { brand: g.brand, value: g.value, quantity: g.quantity, reservation: offerFor(g.offers, reservationId)?.reservation, cards };
    });
    const submitRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions`, {
      method: 'POST',
      body: JSON.stringify({ seller, groups, ...(acceptAgreement ? { acceptAgreement } : {}) }),
    });
    if (!submitRes.ok) {
      const text = await submitRes.text().catch(() => String(submitRes.status));
      return Response.json({ error: `Submission failed: ${text}` }, { status: 502 });
    }

    type SubmissionShape = {
      id: string;
      groups: Array<{ submittedCards?: Array<{ giftCard: { id: number; code: string }; paymentReceivedOn: string; purchasePrice: number }> }>;
    };
    const submission = await ccJson<SubmissionShape>(submitRes, 'Submissions');

    // POST response doesn't include submittedCards — fetch the detail to get them
    const detailRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions/${submission.id}`);
    const detail = detailRes.ok
      ? await ccJson<SubmissionShape>(detailRes, `Submissions/${submission.id}`)
      : submission;

    await prisma.giftCard.updateMany({
      where: { id: { in: cardsToSubmit.map(c => c.id) } },
      // Where CC actually put them, in case it did not list the picked reservation.
      data: { ccSubmittedAt: new Date(), ccReservationId: offerReservationId(firstOffer, reservationId) },
    });

    // Populate ccGiftCardId by matching card code suffix from submittedCards
    const submittedCards = detail.groups.flatMap(g => g.submittedCards ?? []);
    // Only a code that fits exactly one card (and one entry) is matched; the
    // rest stay unmatched rather than sharing a CardCenter id.
    const { matches: idMatches, ambiguous } = matchBySuffix(cardsToSubmit, submittedCards, sc => sc.giftCard.code);
    for (const a of ambiguous) {
      console.warn(`[cardcenter/fulfill-reservation] ambiguous code suffix for CC card ${a.sub.giftCard.id}: ${a.cards.length} local cards fit, left unmatched`);
    }
    for (const { card, sub: match } of idMatches) {
      await prisma.giftCard.update({
        where: { id: card.id },
        data: { ccGiftCardId: String(match.giftCard.id) },
      });
    }

    await dropReconciled(userId);

    const receivedOn = submittedCards[0]?.paymentReceivedOn;
    const orderUpdate: Record<string, unknown> = {};
    if (receivedOn) {
      // Multi-batch: use the latest expected date so the order isn't
      // flagged overdue while later-batch payments are still pending.
      // CC sends receivedOn as a bare "YYYY-MM-DD"; anchor at noon UTC
      // so the date lands correctly in US timezones (bare date string
      // parses as UTC midnight, which becomes previous day in PDT/PST).
      const currentOrder = await prisma.order.findUnique({ where: { id: orderId }, select: { overdueAt: true } });
      const incoming = new Date(`${receivedOn}T12:00:00Z`);
      const existing = currentOrder?.overdueAt ?? null;
      orderUpdate.overdueAt = existing && existing > incoming ? existing : incoming;
      orderUpdate.groupReferenceId = `P${seller.id}-${receivedOn.replace(/-/g, '')}`;
    }
    const totalSalePrice = submittedCards.reduce((sum, sc) => sum + sc.purchasePrice, 0);
    if (totalSalePrice > 0) {
      // Accumulate when the order already has other submitted batches;
      // otherwise this is the first submission and we set the total
      // directly. See reserve/route.ts for the twin.
      const priorSubmittedCount = await prisma.giftCard.count({
        where: {
          orderId,
          ccSubmittedAt: { not: null },
          id: { notIn: cardsToSubmit.map(c => c.id) },
        },
      });
      if (priorSubmittedCount > 0) {
        const o = await prisma.order.findUnique({ where: { id: orderId }, select: { salePrice: true } });
        orderUpdate.salePrice = (o?.salePrice ?? 0) + totalSalePrice;
      } else {
        orderUpdate.salePrice = totalSalePrice;
      }
    }
    if (Object.keys(orderUpdate).length) {
      await prisma.order.updateMany({ where: { id: orderId, locked: false }, data: orderUpdate });
    }

    // Photos go after the submit is fully recorded; autoSendImages never throws,
    // so an image problem can't fail or undo the submit.
    const images = await autoSendImages(userId, { userId, email: emailSetting.value, password: passwordSetting.value }, cardsToSubmit.map(c => c.id));

    return Response.json({ images, submitted: cardsToSubmit.length, skipped: cards.length - cardsToSubmit.length, overdueAt: receivedOn ?? null });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/fulfill-reservation/route.ts', e);
    console.error('[cardcenter/fulfill-reservation]', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
