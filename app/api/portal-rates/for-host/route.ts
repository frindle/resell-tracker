import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { getSetting, prisma } from '@/lib/db';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { bestForHost, cleanHost } from '@/lib/portalForHost';

export const dynamic = 'force-dynamic';

// GET /api/portal-rates/for-host?host=www.bestbuy.com
//   200 { merchant, best: { portal, rate, clickUrl | null }, rates: [{ portal, rate, clickUrl | null, ratesAt }], goUrl, asOf }
//   400 bad host, 404 no merchant with a usable (non-excluded) rate for it.
// goUrl is a relative /go link on this app's origin. clickUrl is the portal's
// own store page when one was saved, else null (no deep link is ever invented).
export async function GET(req: NextRequest) {
  const host = cleanHost(req.nextUrl.searchParams.get('host'));
  if (!host) return Response.json({ error: 'host must be a bare hostname' }, { status: 400 });
  try {
    // Session first, else the extension's user-id claim (honoured only with the shared secret, like the other extension routes).
    const uid = resolveExtensionUserId(req, await getSessionUserId());
    const [rates, ig] = await Promise.all([prisma.portalRate.findMany(), getSetting(uid ?? null, 'ignored_portals')]);
    let ignored: string[] = [];
    try { const v = JSON.parse(ig?.value ?? '[]'); if (Array.isArray(v)) ignored = v.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
    const hit = bestForHost(host, rates, ignored);
    return hit ? Response.json(hit) : Response.json({ error: 'no portal rate for that host' }, { status: 404 });
  } catch (e) {
    reportRouteFailure('app/api/portal-rates/for-host/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
