import { plansResponse } from '@/lib/stepPlan';
import { currentPlans } from '@/lib/stepPlanLoaded';
import { noteNegotiation } from '@/lib/extensionNegotiationDb';

// The extension's step plans (exact text) and the detached Ed25519 signature (null when there is
// none). The pair is the newest signed copy the tracker has verified: plans are signed on merge and
// fetched from the `signed-plans` branch (lib/plansSource.ts), with the image's config/plans.json as
// the fallback. Same extension-secret guard as the scrape config. ETag = plan version + content hash
// + sig; If-None-Match gets a 304. An invalid file is logged and answered with a 500, so the
// extension keeps its cache.
// The query string (interp, steps, caps) is what the extension can run; it is kept so the scheduler can pick
// a plan or the older command per extension (lib/carrierPlan.ts supportsTrackCarrierPlan). A 304 means the extension
// holds the plan file with that ETag (it only stores a file whose signature verified).
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const res = plansResponse(req, currentPlans());
  if (res.status === 200 || res.status === 304) {
    const search = new URL(req.url).search;
    await noteNegotiation(search, res.status === 304 ? res.headers.get('ETag') : null).catch(e => console.error('[plans] negotiation not saved:', String(e).slice(0, 120)));
  }
  return res;
}
