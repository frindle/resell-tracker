import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { markOwnCancel } from '@/lib/buyToday/load';

// "I cancelled this myself" on one of the signed-in person's own cancelled orders.
export async function POST(req: Request) {
  const uid = await getSessionUserId();
  if (!uid) return Response.json({ error: 'Sign in first' }, { status: 401 });
  const body = await req.json().catch(() => null) as { orderId?: unknown } | null;
  if (!Number.isInteger(body?.orderId)) return Response.json({ error: 'No order given' }, { status: 400 });
  try {
    return await markOwnCancel(uid, body!.orderId as number) ? Response.json({ ok: true }) : Response.json({ error: 'Not found' }, { status: 404 });
  } catch (e) {
    reportRouteFailure('app/api/buy-today/cancels/route.ts', e);
    return Response.json({ error: 'That could not be saved' }, { status: 500 });
  }
}
