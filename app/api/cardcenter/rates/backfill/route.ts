import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { runRateBackfillGuarded } from '@/lib/ccRateBackfill';

export const dynamic = 'force-dynamic';

// GET: dry run. Counts of cards that would change, no writes; at most one Card Center history call per brand.
export async function GET() {
  try {
    const userId = await getSessionUserId();
    return Response.json(await runRateBackfillGuarded(userId, { dryRun: true }));
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/rates/backfill/route.ts', e);
    return Response.json({ error: 'Rate backfill failed' }, { status: 500 });
  }
}

// POST: apply. 409 while another run is going.
export async function POST() {
  try {
    const userId = await getSessionUserId();
    const r = await runRateBackfillGuarded(userId, {});
    return Response.json(r, { status: 'busy' in r ? 409 : 200 });
  } catch (e) {
    reportRouteFailure('app/api/cardcenter/rates/backfill/route.ts', e);
    return Response.json({ error: 'Rate backfill failed' }, { status: 500 });
  }
}
