import { plansResponse } from '@/lib/stepPlan';
import { loadedPlans } from '@/lib/stepPlanLoaded';
import { recordNegotiation } from '@/lib/planNegotiation';

// The extension's step plans (config/plans.json, exact text) and the detached Ed25519
// signature (config/plans.json.sig, null when absent). Same extension-secret guard as the
// scrape config. ETag = plan version + content hash + sig; If-None-Match gets a 304. An invalid
// file is logged at load and answered with a 500, so the extension keeps its cache.
// The ?interp= and ?steps= query (what the extension can run) is recorded after an authorised answer.
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const res = await plansResponse(req, loadedPlans);
  if (res.status === 200 || res.status === 304) void recordNegotiation(req.url);
  return res;
}
