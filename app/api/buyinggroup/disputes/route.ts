import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { loadDisputes } from '@/lib/bgDisputesRun';

export const dynamic = 'force-dynamic';

// The user's stored BuyingGroup price disputes (any status) that belong to an order.
export async function GET() {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'not signed in' }, { status: 401 });
    return Response.json({ disputes: Object.values(await loadDisputes(userId)).filter(d => d.orderId != null) });
  } catch (e) {
    reportRouteFailure('app/api/buyinggroup/disputes/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
