import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { fulfillReservation } from '@/lib/ccFulfill';
import { NextRequest } from 'next/server';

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
    const r = await fulfillReservation(userId, reservationId, cardIds);
    return Response.json(r.body, { status: r.status });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/fulfill-reservation/route.ts', e);
    console.error('[cardcenter/fulfill-reservation]', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
