import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { loadInvoiceMoneyWithStatus } from '@/lib/bloomInvoiceService';
import { loadBloomPart } from '@/lib/analyticsBloom';

// The Bloom Ledger half of the Analytics page. Slow on purpose (the ledger takes 10-30 s to tally the running month), which is
// why it is its own request: /api/analytics answers at once and the page fills this in when it arrives. An old good figure is
// served immediately (with its as-of time) while a new read runs; only a process that never read one waits.
export async function GET() {
  try {
    const userId = await getSessionUserId();
    return Response.json(await loadBloomPart(() => loadInvoiceMoneyWithStatus(userId), new Date()));
  } catch (e) {
    reportRouteFailure('app/api/analytics/bloom/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
