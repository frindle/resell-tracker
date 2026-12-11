import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { confirmClaim } from '@/lib/bgClaimsConfirm';
import { NextRequest } from 'next/server';

// POST { paymentId, orderId | orderIds, amountsCents? }: the user confirms a claim payment for that order, or splits it across several (evenly, or by amountsCents).
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    const body = await req.json() as { paymentId?: unknown; orderId?: unknown; orderIds?: unknown; amountsCents?: unknown };
    const ids = (Array.isArray(body.orderIds) ? body.orderIds : [body.orderId]).map(Number);
    const amounts = body.amountsCents == null ? undefined : (Array.isArray(body.amountsCents) ? body.amountsCents.map(Number) : [NaN]);
    if (typeof body.paymentId !== 'string' || !body.paymentId || !ids.length || !ids.every(Number.isInteger)) return Response.json({ error: 'paymentId and orderId or orderIds required' }, { status: 400 });
    const r = await confirmClaim(userId, body.paymentId, ids, amounts);
    return r.ok ? Response.json({ ok: true, already: r.already }) : Response.json({ error: r.error }, { status: r.status });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/claims/confirm/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
