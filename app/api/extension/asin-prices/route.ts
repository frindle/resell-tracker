import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { isAsin } from '@/lib/asinPrices';
import { asinPricesFor } from '@/lib/asinPricesCache';

export const dynamic = 'force-dynamic';

// The Amazon product page shows what each buying group pays for the item: the open BFMR and BG deals whose
// Amazon links carry this ASIN. Served from a 15-minute cache; a page view never reaches BFMR or BG.
export async function GET(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const asin = new URL(req.url).searchParams.get('asin') ?? '';
    if (!isAsin(asin)) return Response.json({ error: 'asin must be 10 characters, A-Z and 0-9' }, { status: 400 });
    return Response.json({ asin, prices: await asinPricesFor(userId, asin) });
  } catch (e) {
    reportRouteFailure('app/api/extension/asin-prices/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
