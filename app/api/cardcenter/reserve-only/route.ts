import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { ccApiFetch, ccJson } from '@/lib/cardcenter';
import { NextRequest } from 'next/server';

// POST /api/cardcenter/reserve-only
// Body: { buyOrderId: number, quantity: number }
// Creates a reservation without submitting any cards — used from the Rates page.
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    const { buyOrderId, quantity } = await req.json() as { buyOrderId: number; quantity: number };

    if (!buyOrderId || !quantity) {
      return Response.json({ error: 'buyOrderId and quantity are required' }, { status: 400 });
    }

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(userId, 'cc_email'),
      getSetting(userId, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ error: 'CardCenter credentials not configured' }, { status: 400 });
    }

    const reserveRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Rates/${buyOrderId}/Actions/ReserveCap`, {
      method: 'POST',
      body: JSON.stringify({ quantity }),
    });
    if (!reserveRes.ok) {
      const text = await reserveRes.text().catch(() => String(reserveRes.status));
      return Response.json({ error: `ReserveCap failed: ${text}` }, { status: 502 });
    }

    const submission = await ccJson<{
      id: string;
      groups: Array<{ reservation: { id: number; status: string; submissionDeadline?: string } }>;
    }>(reserveRes, 'ReserveCap');

    const submissionId = submission.id;
    let reservation = submission.groups?.[0]?.reservation;
    const deadline = Date.now() + 30000;
    while (reservation?.status === 'Processing' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 1500));
      const pollRes = await ccApiFetch(userId, emailSetting.value, passwordSetting.value, `/Api/Submissions/${submissionId}`);
      if (pollRes.ok) {
        const data = await ccJson<typeof submission>(pollRes, `Submissions/${submissionId}`);
        reservation = data.groups?.[0]?.reservation;
      }
    }

    if (reservation?.status !== 'Approved') {
      return Response.json({ error: `Reservation did not approve in time (status: ${reservation?.status ?? 'unknown'})` }, { status: 504 });
    }

    return Response.json({
      reservationId: reservation.id,
      submissionId,
      submissionDeadline: reservation.submissionDeadline,
    });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/reserve-only/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
