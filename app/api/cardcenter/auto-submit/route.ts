import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { AUTO_SUBMIT_KEY } from '@/lib/ccAutoSubmitPlan';
import { cancelPlan, linkByButton } from '@/lib/ccAutoSubmitRun';
import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

// GET  /api/cardcenter/auto-submit?orderId=N  -> { enabled, plans: [{ id, reservationId, status, reason, rate, cards }] } for the order's cards
// POST /api/cardcenter/auto-submit { reservationId, cardIds } -> links the cards to a PENDING reservation (the button wins over an automatic link)
// DELETE /api/cardcenter/auto-submit?id=N -> cancels a plan that has not started submitting
export async function GET(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    const orderId = Number(new URL(req.url).searchParams.get('orderId'));
    if (!Number.isInteger(orderId)) return Response.json({ error: 'orderId required' }, { status: 400 });
    const enabled = (await getSetting(userId, AUTO_SUBMIT_KEY))?.value === 'true';
    const plans = await prisma.ccPlannedSubmission.findMany({
      where: { userId, orderId, status: { in: ['waiting', 'submitting', 'held'] } },
      select: { id: true, reservationId: true, status: true, reason: true, rate: true, _count: { select: { cards: true } } },
      orderBy: { id: 'asc' },
    });
    return Response.json({ enabled, plans: plans.map(({ _count, ...p }) => ({ ...p, cards: _count.cards })) });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/auto-submit/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    const { reservationId, cardIds } = await req.json() as { reservationId?: unknown; cardIds?: unknown };
    if (!Number.isInteger(reservationId) || !Array.isArray(cardIds) || !cardIds.every(Number.isInteger)) {
      return Response.json({ error: 'reservationId and cardIds are required' }, { status: 400 });
    }
    // Number(): the id goes into a CardCenter address, so only a real number may pass (CodeQL js/request-forgery).
    const r = await linkByButton(userId, Number(reservationId), cardIds.map(Number));
    return r.ok ? Response.json(r) : Response.json({ error: r.error }, { status: 409 });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/auto-submit/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return Response.json({ error: 'Not signed in' }, { status: 401 });
    const id = Number(new URL(req.url).searchParams.get('id'));
    if (!Number.isInteger(id)) return Response.json({ error: 'id required' }, { status: 400 });
    return (await cancelPlan(userId, id)) ? Response.json({ ok: true }) : Response.json({ error: 'Cannot cancel' }, { status: 409 });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/auto-submit/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
