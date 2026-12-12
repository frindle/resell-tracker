import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';

// POST { orderId, bgClaimId }: record the group's claim id on an order (blank clears it). The next sync links a payment that names it.
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    const body = await req.json() as { orderId?: unknown; bgClaimId?: unknown };
    const orderId = Number(body.orderId);
    if (!Number.isInteger(orderId)) return Response.json({ error: 'orderId required' }, { status: 400 });
    const id = typeof body.bgClaimId === 'string' ? body.bgClaimId.trim().slice(0, 64) : '';
    const res = await prisma.order.updateMany({ where: { id: orderId, userId }, data: { bgClaimId: id || null } });
    return res.count ? Response.json({ ok: true }) : Response.json({ error: 'no such order' }, { status: 404 });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/claims/claim-id/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
