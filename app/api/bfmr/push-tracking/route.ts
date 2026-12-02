import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { submitTracking } from '@/lib/bfmrWeb';
import { isRestWrites } from '@/lib/bfmrTransport';
import { makeRestFetch, pushTrackingRest } from '@/lib/bfmrRestFlows';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome, countSummary } from '@/lib/groupActionLabels';

export async function POST() {
  const userId = await getSessionUserId();
  const uid = userId ?? null;

  const restOn = isRestWrites((await getSetting(uid, 'bfmr_write_transport'))?.value);
  const emailRow = restOn ? null : await getSetting(uid, 'bfmr_email');
  const passwordRow = restOn ? null : await getSetting(uid, 'bfmr_password');
  if (!restOn && (!emailRow?.value || !passwordRow?.value)) {
    return new Response('BFMR credentials not configured', { status: 400 });
  }
  let restCreds: { apiKey: string; apiSecret: string } | null = null;
  if (restOn) {
    const [k, s] = await Promise.all([getSetting(uid, 'bfmr_api_key'), getSetting(uid, 'bfmr_api_secret')]);
    if (!k?.value || !s?.value) return new Response('BFMR API key/secret not configured', { status: 400 });
    restCreds = { apiKey: k.value, apiSecret: s.value };
  }

  const orders = await prisma.order.findMany({
    where: {
      userId: uid,
      trackingNumbers: { not: null },
      orderNumber: { not: null },
    },
    select: { id: true, orderNumber: true, trackingNumbers: true },
  });
  const localIdByNumber = new Map<string, number>();
  for (const o of orders) if (o.orderNumber && !localIdByNumber.has(o.orderNumber)) localIdByNumber.set(o.orderNumber, o.id);

  // One group_action row per local order the call covered: the numbers BFMR accepted on success
  // (sentByOrder), or every order we tried when the call threw.
  const recordPush = async (sentByOrder: Map<string, string[]>, error?: unknown) => {
    const outcome = groupActionOutcome(error);
    for (const [orderNumber, trackings] of sentByOrder) {
      const orderId = localIdByNumber.get(orderNumber);
      if (orderId === undefined) continue;
      await recordGroupAction({
        userId: uid, group: 'BFMR', action: 'submit_tracking', orderId, source: 'manual',
        result: outcome.result, status: outcome.status ?? null,
        summary: countSummary(trackings.length, 'tracking number'),
        detail: { trackingNumbers: trackings },
      });
    }
  };

  // Build trackingMap: { [orderNumber]: trackingNumber[] }
  // Pass ALL tracking numbers per order so split shipments submit in full
  // when BFMR exposes N rows for the same order_id. submitTracking() pops
  // one tracking per matched row and skips rows that already have one set.
  const trackingMap: Record<string, string[]> = {};
  for (const o of orders) {
    if (!o.orderNumber || !o.trackingNumbers) continue;
    const trackings = o.trackingNumbers.split(',').map(t => t.trim()).filter(Boolean);
    if (trackings.length > 0) trackingMap[o.orderNumber] = trackings;
  }

  if (Object.keys(trackingMap).length === 0) {
    return Response.json({ pushed: 0 });
  }

  try {
    if (restOn && restCreds) {
      const sent = await pushTrackingRest(makeRestFetch(30_000), restCreds, trackingMap, { getFetch: makeRestFetch(8_000) });
      const sentByOrder = new Map<string, string[]>();
      for (const row of sent) {
        const reservation = await prisma.bfmrReservation.findFirst({
          where: { userId: uid, reserveId: row.reserveId, purchaseId: row.purchaseId },
          select: { id: true, bfmrOrderId: true },
        });
        if (reservation?.bfmrOrderId) {
          sentByOrder.set(reservation.bfmrOrderId, [...(sentByOrder.get(reservation.bfmrOrderId) ?? []), row.trackingNumber]);
        }
        if (!reservation) continue; // BFMR still got it
        await prisma.bfmrSubmittedShipment.create({
          data: { reservationId: reservation.id, qty: row.qty, trackingNumber: row.trackingNumber },
        });
      }
      await recordPush(sentByOrder);
      return Response.json({ pushed: Object.keys(trackingMap).length, submitted: sent.length });
    }
    const submitted = await submitTracking(emailRow?.value ?? '', passwordRow?.value ?? '', trackingMap, uid);
    const submittedByOrder = new Map<string, string[]>();
    for (const row of submitted) {
      submittedByOrder.set(row.orderId, [...(submittedByOrder.get(row.orderId) ?? []), row.trackingNumber]);
    }
    await recordPush(submittedByOrder);

    // Record what actually went out so the reservation UI (which derives
    // "remaining qty" from BfmrSubmittedShipment, same as the manual
    // per-reservation submit path) reflects it — without this, an
    // automatic push here silently submitted to BFMR but our own DB kept
    // showing "no tracking yet" / "0 of N submitted" forever.
    for (const row of submitted) {
      const reservation = await prisma.bfmrReservation.findFirst({
        where: { userId: uid, bfmrOrderId: row.orderId, myTrackerId: row.myTrackerId },
        select: { id: true },
      });
      if (!reservation) continue; // no local reservation to attribute this row to; BFMR still got it
      await prisma.bfmrSubmittedShipment.create({
        data: { reservationId: reservation.id, qty: row.qty, trackingNumber: row.trackingNumber },
      });
    }

    return Response.json({ pushed: Object.keys(trackingMap).length, submitted: submitted.length });
  } catch (e) {
    await recordPush(new Map(Object.entries(trackingMap)), e);
    return new Response(String(e), { status: 502 });
  }
}
