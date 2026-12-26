import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { loadBuyToday } from '@/lib/buyToday/load';

export const dynamic = 'force-dynamic';

// The signed-in person's own buy list. The user comes from the session cookie only: no header or parameter names another one.
export async function GET(req: Request) {
  const uid = await getSessionUserId();
  if (!uid) return Response.json({ error: 'Sign in first' }, { status: 401 });
  try {
    return Response.json(await loadBuyToday(uid, { fresh: new URL(req.url).searchParams.get('fresh') === '1' }));
  } catch (e) {
    reportRouteFailure('app/api/buy-today/route.ts', e);
    return Response.json({ error: 'The buy list could not be built' }, { status: 500 });
  }
}
