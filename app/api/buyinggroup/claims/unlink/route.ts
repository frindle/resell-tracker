import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { unlinkClaim } from '@/lib/bgClaimsConfirm';
import { NextRequest } from 'next/server';

// POST { paymentId }: the user undoes a wrong claim payment link; the order's claim total is recomputed.
export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    const body = await req.json() as { paymentId?: unknown };
    if (typeof body.paymentId !== 'string' || !body.paymentId) return Response.json({ error: 'paymentId required' }, { status: 400 });
    const r = await unlinkClaim(userId, body.paymentId);
    return r.ok ? Response.json({ ok: true }) : Response.json({ error: r.error }, { status: r.status });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/claims/unlink/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
