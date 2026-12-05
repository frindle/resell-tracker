import { getSessionUserId } from '@/lib/auth';
import { crossGroupFor } from '@/lib/crossGroupIndex';

export const dynamic = 'force-dynamic';

// Flags for deals that another group pays more for. Answers from the last
// snapshot (refreshed in the background), so it is fast; `pending: true` means
// the first build is still running. Never an error: a group that is down is
// listed under `skipped`.
export async function GET() {
  const uid = await getSessionUserId();
  try {
    return Response.json(await crossGroupFor(uid ?? null));
  } catch {
    return Response.json({ flags: {}, skipped: [], threshold: 1, asOf: Date.now(), error: 'cross-group lookup failed' });
  }
}
