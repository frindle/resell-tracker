import { dropReconciled } from '@/lib/ccReconciledDb';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { offerFor, offerReservationId } from '@/lib/ccOffer';
import { ccApiFetch, ccJson, findDuplicateCardCodes } from '@/lib/cardcenter';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { isReviewCard } from '@/lib/giftCardReview';
import { autoSendImages } from '@/lib/cardcenterImages';
import { NextRequest } from 'next/server';
import { matchBySuffix } from '@/lib/ccCodeMatch';
import { reservationRateWhere } from '@/lib/ccRateBackfill';
import { claimCards, CLAIM_MARKER } from '@/lib/ccClaim';

// POST /api/cardcenter/reserve
// Body: { buyOrderId: number, quantity: number, cardIds: number[] }
// Creates a reservation then immediately submits the card codes against it.
export async function POST(req: NextRequest) {
  try {
    // Accepts the X-Extension-User-Id claim as well as a session cookie: the
    // waitlist runner calls this over loopback with no cookie, and would
    // otherwise act as userId null and find none of the user's cards.
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    const { buyOrderId, quantity, cardIds } = await req.json() as {
      buyOrderId: number;
      quantity: number;
      cardIds: number[];
    };

    if (!buyOrderId || !quantity || !cardIds?.length) {
      return Response.json({ error: 'buyOrderId, quantity, and cardIds are required' }, { status: 400 });
    }

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(userId, 'cc_email'),
      getSetting(userId, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured' }, { status: 400 });
    }

    // Verify all cards belong to this user and get their codes + PINs
    let cards = await prisma.giftCard.findMany({
      where: { id: { in: cardIds }, order: { userId } },
      select: { id: true, cardNumber: true, pin: true, orderId: true, codeSource: true },
    });
    if (cards.length !== cardIds.length) {
      return Response.json({ error: 'Invalid card IDs' }, { status: 403 });
    }
    if (cards.some(isReviewCard)) {
      return Response.json({ error: 'Card needs review: set its merchant and value first' }, { status: 409 });
    }

    // Claim the cards atomically: an auto and a manual waitlist run can reach
    // this point for the same card at once. Each claim is ONE conditional
    // update (not yet submitted, not yet reserved), so a card is reserved by
    // only one caller. The marker is replaced by the real reservation id below
    // and released in the finally block when the flow stops before that.
    const { claimed, skipped } = await claimCards(
      cards.map(c => c.id),
      {
        tryClaim: async id => (await prisma.giftCard.updateMany({
          where: { id, ccSubmittedAt: null, ccReservationId: null },
          data: { ccReservationId: CLAIM_MARKER },
        })).count === 1,
      },
    );
    if (skipped.length > 0) console.warn(`[cardcenter/reserve] skipping ${skipped.length} card(s) already submitted or reserved`);
    if (claimed.length === 0) {
      return Response.json({ error: 'Cards are already submitted or reserved', skipped }, { status: 409 });
    }
    // Reserve only as many units as there are cards we hold: the request's
    // quantity counted cards the claim has since filtered out.
    const reserveQty = Math.min(quantity, claimed.length);
    const claimedSet = new Set(claimed);
    cards = cards.filter(c => claimedSet.has(c.id));
    // Set once the submission POST has been accepted: from then on the cards
    // are on CardCenter and must not be released for a retry.
    let submissionPosted = false;
    try {

    // Create reservation via ReserveCap
    const reserveRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Rates/${buyOrderId}/Actions/ReserveCap`, {
      method: 'POST',
      body: JSON.stringify({ quantity: reserveQty }),
    });
    if (!reserveRes.ok) {
      const text = await reserveRes.text().catch(() => String(reserveRes.status));
      return Response.json({ error: `ReserveCap failed: ${text}` }, { status: 502 });
    }

    const reserveCap = await ccJson<{
      id: string;
      groups: Array<{ reservation: { id: number; status: string; submissionDeadline?: string; submissionToken?: string } }>;
    }>(reserveRes, 'ReserveCap');

    const submissionId = reserveCap.id;

    // Poll until reservation is Approved (up to 30s)
    let reservation = reserveCap.groups?.[0]?.reservation;
    const deadline = Date.now() + 30000;
    while (reservation?.status === 'Processing' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1500));
      const pollRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions/${submissionId}`);
      if (pollRes.ok) {
        const data = await ccJson<typeof reserveCap>(pollRes, `Submissions/${submissionId}`);
        reservation = data.groups?.[0]?.reservation;
      }
    }

    if (reservation?.status !== 'Approved') {
      return Response.json({ error: `Reservation did not approve in time (status: ${reservation?.status ?? 'unknown'})` }, { status: 504 });
    }

    // Submit card codes immediately against the approved reservation
    // Only submit as many cards as the reservation allows
    const cardsToSubmit = cards.slice(0, reserveQty);

    // Reject duplicate card codes locally — CC would 400 the whole batch
    // with "Duplicate of <brand> entry redacted on line X".
    const dup = findDuplicateCardCodes(cardsToSubmit);
    if (dup) {
      return Response.json({
        error: `Duplicate card codes: line ${dup.firstIndex + 1} and line ${dup.secondIndex + 1} have the same code. Fix or remove one before submitting.`,
        duplicateCardIds: dup.cardIds,
      }, { status: 400 });
    }

    // Only link the reservation to cards we're actually submitting
    await prisma.giftCard.updateMany({
      where: { id: { in: cardsToSubmit.map(c => c.id) } },
      data: { ccReservationId: reservation.id, ccSubmissionId: submissionId },
    });
    // CC parses each line as `<code>,<pin>` (verified 2026-06-27).
    const codes = cardsToSubmit
      .map(c => c.pin ? `${c.cardNumber},${c.pin}` : c.cardNumber)
      .join('\n');

    const parseRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Reservations/${reservation.id}/ParsedCards`, {
      method: 'POST',
      body: JSON.stringify({ text: codes }),
    });

    if (!parseRes.ok) {
      const text = await parseRes.text().catch(() => String(parseRes.status));
      return Response.json({
        reservationId: reservation.id,
        submissionDeadline: reservation.submissionDeadline,
        submitError: `ParsedCards failed: ${text}`,
      });
    }

    const parsed = await ccJson<{ submission: { groups: unknown[] } }>(parseRes, `Reservations/${reservation.id}/ParsedCards`);

    // Fetch full reservation for seller info
    const reservationDetailRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Reservations/${reservation.id}`);
    const reservationDetail = reservationDetailRes.ok
      ? await ccJson<{ id: number; seller: { id: number; email: string }; brand: { id: number; name: string; slug: string; type: string; image: { id: string } }; quantity: number }>(reservationDetailRes, `Reservations/${reservation.id}`)
      : null;

    if (!reservationDetail) {
      return Response.json({
        reservationId: reservation.id,
        submissionDeadline: reservation.submissionDeadline,
        submitError: 'Could not fetch reservation detail for seller info',
      });
    }

    type ParsedCard = { brand: unknown; value: unknown; code: string };
    type ParsedGroup = { brand: unknown; value: unknown; quantity: number; offers: Array<{ reservation: Record<string, unknown> }> };
    const parsedTyped = parsed as unknown as {
      cards: Array<ParsedCard>;
      submission: { groups: Array<ParsedGroup>; sellerAgreement?: { agreement?: { id: string; date: string } } };
    };
    const firstOffer = offerFor(parsedTyped.submission.groups[0]?.offers, reservation.id);
    if (!firstOffer?.reservation) {
      return Response.json({ reservationId: reservation.id, submissionDeadline: reservation.submissionDeadline, submitError: 'ParsedCards returned no reservation in offers' });
    }
    const seller = firstOffer.reservation.seller as { id: number; email: string };
    const acceptAgreement = parsedTyped.submission.sellerAgreement?.agreement;
    let cardIdx = 0;
    const groups = parsedTyped.submission.groups.map(g => {
      const cards = parsedTyped.cards.slice(cardIdx, cardIdx + g.quantity);
      cardIdx += g.quantity;
      return { brand: g.brand, value: g.value, quantity: g.quantity, reservation: offerFor(g.offers, reservation.id)?.reservation, cards };
    });
    const submitRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions`, {
      method: 'POST',
      body: JSON.stringify({ seller, groups, ...(acceptAgreement ? { acceptAgreement } : {}) }),
    });

    if (!submitRes.ok) {
      const text = await submitRes.text().catch(() => String(submitRes.status));
      return Response.json({
        reservationId: reservation.id,
        submissionDeadline: reservation.submissionDeadline,
        submitError: `Submission failed: ${text}`,
      });
    }

    submissionPosted = true;
    type SubmissionShape = {
      id: string;
      groups: Array<{ submittedCards?: Array<{ giftCard: { id: number; code: string }; paymentReceivedOn: string; purchasePrice: number }> }>;
    };
    const submitResult = await ccJson<SubmissionShape>(submitRes, 'Submissions');

    // POST response doesn't include submittedCards — fetch the detail to get them
    const detailRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions/${submitResult.id}`);
    const detail = detailRes.ok
      ? await ccJson<SubmissionShape>(detailRes, `Submissions/${submitResult.id}`)
      : submitResult;

    // Mark only submitted cards as submitted
    await prisma.giftCard.updateMany({
      where: { id: { in: cardsToSubmit.map(c => c.id) } },
      data: {
        ccSubmittedAt: new Date(),
        ccReservationId: offerReservationId(firstOffer, reservation.id),
      },
    });
    // The rate this reservation was made at, read off the reservation itself (a hand-entered rate is kept).
    if (typeof firstOffer.reservation.rate === 'number' && firstOffer.reservation.rate > 0) {
      await prisma.giftCard.updateMany({
        where: reservationRateWhere(cardsToSubmit.map(c => c.id)),
        data: { ccRate: firstOffer.reservation.rate, ccRateSource: 'reservation' },
      });
    }

    // Populate ccGiftCardId by matching card code suffix from submittedCards
    const submittedCards = detail.groups.flatMap(g => g.submittedCards ?? []);
    // Only a code that fits exactly one card (and one entry) is matched; the
    // rest stay unmatched rather than sharing a CardCenter id.
    const { matches: idMatches, ambiguous } = matchBySuffix(cardsToSubmit, submittedCards, sc => sc.giftCard.code);
    for (const a of ambiguous) {
      console.warn(`[cardcenter/reserve] ambiguous code suffix for CC card ${a.sub.giftCard.id}: ${a.cards.length} local cards fit, left unmatched`);
    }
    for (const { card, sub: match } of idMatches) {
      await prisma.giftCard.update({
        where: { id: card.id },
        data: { ccGiftCardId: String(match.giftCard.id) },
      });
    }

    await dropReconciled(userId);

    const receivedOn = submittedCards[0]?.paymentReceivedOn;
    const orderId = cards[0].orderId;
    const orderUpdate: Record<string, unknown> = {};
    if (receivedOn) {
      // Multi-batch orders: the order's payment-due date should reflect
      // when EVERYTHING has posted, i.e. the latest receivedOn across all
      // submissions. If the order already has an overdueAt further in the
      // future, keep it — otherwise adopt the new one.
      // CC sends receivedOn as a bare date string ("2026-07-20"). Parsing
      // as UTC midnight shifts a day earlier in US timezones. Anchor at
      // noon UTC so July 20 stays July 20 everywhere in North America.
      const currentOrder = await prisma.order.findUnique({ where: { id: orderId }, select: { overdueAt: true } });
      const incoming = new Date(`${receivedOn}T12:00:00Z`);
      const existing = currentOrder?.overdueAt ?? null;
      orderUpdate.overdueAt = existing && existing > incoming ? existing : incoming;
      orderUpdate.groupReferenceId = `P${seller.id}-${receivedOn.replace(/-/g, '')}`;
    }
    const totalSalePrice = submittedCards.reduce((sum, sc) => sum + sc.purchasePrice, 0);
    if (totalSalePrice > 0) {
      // If the order has OTHER cards that were already submitted before
      // this call, we're the second (or third, or Nth) batch on the same
      // order. Add to the existing salePrice instead of overwriting; the
      // previous submission already banked its own total.
      // Cards submitted in THIS call have their ccSubmittedAt set above,
      // so exclude them from the "prior" check.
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
      // Locked orders are an explicit signal that the user has finalized
      // values — don't let reserve flow overwrite salePrice/overdueAt/etc.
      await prisma.order.updateMany({ where: { id: orderId, locked: false }, data: orderUpdate });
    }

    // Photos go after the submit is fully recorded; autoSendImages never throws,
    // so an image problem can't fail or undo the submit.
    const images = await autoSendImages(userId, { userId, email: emailSetting.value, password: passwordSetting.value }, cardsToSubmit.map(c => c.id));

    return Response.json({
      images,
      reservationId: reservation.id,
      submissionDeadline: reservation.submissionDeadline,
      submitted: cardsToSubmit.length,
      submittedIds: cardsToSubmit.map(c => c.id),
      skipped,
      overdueAt: receivedOn ?? null,
    });
    } finally {
      // Release claims that never became a real reservation (failed reserve,
      // cards beyond `quantity`). Rows already given a real id don't match.
      await prisma.giftCard.updateMany({
        where: { id: { in: claimed }, ccReservationId: CLAIM_MARKER },
        data: { ccReservationId: null },
      });
      // A failure after the real reservation id was written but before the
      // submission was accepted leaves the cards unsold yet reserved, and every
      // later waitlist run would 409 on them. Release them so the next run
      // retries; submitted cards (ccSubmittedAt set) are never touched.
      if (!submissionPosted) {
        await prisma.giftCard.updateMany({
          where: { id: { in: claimed }, ccSubmittedAt: null },
          data: { ccReservationId: null, ccSubmissionId: null },
        });
      }
    }
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/reserve/route.ts', e);
    console.error('[cardcenter/reserve]', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
