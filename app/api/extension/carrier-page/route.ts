import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { carrierKey } from '@/lib/carrierQueue';
import { CARRIER_PAGE_MAX_TEXT, saveCarrierPage } from '@/lib/carrierPageSave';

export const dynamic = 'force-dynamic';

// The extension posts the visible text of a FedEx / UPS tracking page it opened. Neither the text nor the
// tracking number is logged.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const body = await req.json().catch(() => null) as { carrier?: unknown; trackingNumber?: unknown; url?: unknown; text?: unknown } | null;
    const carrier = body?.carrier;
    if (carrier !== 'fedex' && carrier !== 'ups') return Response.json({ error: 'carrier must be fedex|ups' }, { status: 400 });
    const trackingNumber = typeof body?.trackingNumber === 'string' ? carrierKey(body.trackingNumber) : '';
    if (!trackingNumber || trackingNumber.length > 40) return Response.json({ error: 'trackingNumber required' }, { status: 400 });
    if (typeof body?.text !== 'string' || !body.text) return Response.json({ error: 'text required' }, { status: 400 });
    if (body.text.length > CARRIER_PAGE_MAX_TEXT) return Response.json({ error: 'page too large' }, { status: 413 });

    const saved = await saveCarrierPage(userId, carrier, trackingNumber, body.text);
    return Response.json({ ok: true, status: saved.status });
  } catch (e) {
    reportRouteFailure('app/api/extension/carrier-page/route.ts', e);
    console.error('[carrier-page] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
