import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { checkingCount, queueChecks } from '@/lib/buyToday/checkDb';
import { loadBuyToday } from '@/lib/buyToday/load';

export const dynamic = 'force-dynamic';

// Has the store pages on the signed-in person's own list opened to read stock and price. The list is built here: the request names no page.
export async function POST() {
  const uid = await getSessionUserId();
  if (!uid) return Response.json({ error: 'Sign in first' }, { status: 401 });
  try {
    await queueChecks(uid, (await loadBuyToday(uid)).rows.map(r => r.url));
    return Response.json({ checking: await checkingCount(new Date()) });
  } catch (e) {
    reportRouteFailure('app/api/buy-today/check/route.ts', e);
    return Response.json({ error: 'The store pages could not be checked' }, { status: 500 });
  }
}
