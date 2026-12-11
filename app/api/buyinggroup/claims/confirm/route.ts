import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { confirmClaim } from '@/lib/bgClaimsConfirm';
import { NextRequest } from 'next/server';

// POST { paymentId, orderId }: the user confirms a suggested claim payment for that order.
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    const body = await req.json() as { paymentId?: unknown; orderId?: unknown };
    const orderId = Number(body.orderId);
    if (typeof body.paymentId !== 'string' || !body.paymentId || !Number.isInteger(orderId)) return Response.json({ error: 'paymentId and orderId required' }, { status: 400 });
    const r = await confirmClaim(userId, body.paymentId, orderId);
    return r.ok ? Response.json({ ok: true, already: r.already }) : Response.json({ error: r.error }, { status: r.status });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/claims/confirm/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
