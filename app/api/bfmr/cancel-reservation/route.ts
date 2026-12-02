import { NextRequest } from 'next/server';
import { getSetting, prisma } from '@/lib/db';
import { cancelReservation } from '@/lib/bfmrWeb';
import { getSessionUserId } from '@/lib/auth';
import { getBfmrRestCreds, cancelReservationsRest } from '@/lib/bfmrDeals';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  const uid = userId ?? null;

  const { trackerRow } = await req.json() as { trackerRow: Record<string, unknown> };
  if (!trackerRow) return new Response('trackerRow required', { status: 400 });

  const creds = await getBfmrRestCreds(uid);
  const reserveId = trackerRow.reserve_id != null ? String(trackerRow.reserve_id) : '';

  // One group_action row per cancel attempt: local order and reservation are looked up by the BFMR ids on the row.
  const recordCancel = async (result: 'ok' | 'error' | 'skipped', summary: string, error?: unknown) => {
    const bfmrOrderNo = trackerRow.order_id != null ? String(trackerRow.order_id) : '';
    let orderId: number | null = null;
    let reservationId: number | null = null;
    try {
      if (bfmrOrderNo) {
        const order = await prisma.order.findFirst({ where: { orderNumber: bfmrOrderNo, ...(uid ? { userId: uid } : { userId: null }) }, select: { id: true } });
        orderId = order?.id ?? null;
      }
      if (reserveId) {
        const reservation = await prisma.bfmrReservation.findFirst({ where: { userId: uid, reserveId }, select: { id: true } });
        reservationId = reservation?.id ?? null;
      }
    } catch { /* ids stay null: the row is still worth writing */ }
    await recordGroupAction({
      userId: uid, group: 'BFMR', action: 'cancel_reservation', source: 'manual',
      orderId, reservationId,
      result, status: error === undefined ? null : groupActionOutcome(error).status ?? null, summary,
      detail: { reserveId: reserveId || null, bfmrOrderNo: bfmrOrderNo || null, qty: trackerRow.qty ?? null },
    });
  };
  try {
    if (creds) {
      if (!reserveId) return new Response('This row has no reservation id to cancel', { status: 400 });
      const invalid = await cancelReservationsRest(creds, [reserveId]);
      if (invalid.length) {
        await recordCancel('error', 'BFMR refused the cancel');
        return new Response(`BFMR wouldn't cancel reservation ${reserveId} (already purchased or closed?)`, { status: 409 });
      }
      await recordCancel('ok', 'reservation cancelled');
    } else {
      const emailRow = await getSetting(uid, 'bfmr_email');
      const passwordRow = await getSetting(uid, 'bfmr_password');
      if (!emailRow?.value || !passwordRow?.value) {
        return new Response('BFMR not configured: add your API key and secret in Settings', { status: 400 });
      }
      await cancelReservation(emailRow.value, passwordRow.value, trackerRow, uid);
      await recordCancel('ok', 'reservation cancelled');
    }
  } catch (e) {
    await recordCancel('error', 'cancel failed', e);
    return new Response(`BFMR cancel failed: ${String(e)}`, { status: 502 });
  }

  // Update local order status if we can find it by order_id
  const orderId = trackerRow.order_id as string | undefined;
  if (orderId) {
    await prisma.order.updateMany({
      where: { orderNumber: orderId, ...(uid ? { userId: uid } : { userId: null }) },
      data: { bfmrStatus: 'cancelled' },
    });
  }

  return new Response(null, { status: 204 });
}
