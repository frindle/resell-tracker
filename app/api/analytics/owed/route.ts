import { getSessionUserId } from '@/lib/auth';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { loadOwedByGroup } from '@/lib/owedByGroupDb';

// "Owed by group" on the Analytics page: every open order, not tied to the period buttons. Selects only what paymentStatus
// and the delivery lookup need, and never waits on Bloom Ledger.
export async function GET() {
  try {
    const userId = await getSessionUserId();
    return Response.json(await loadOwedByGroup(userId, new Date()));
  } catch (e) {
    reportRouteFailure('app/api/analytics/owed/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
