import { getSessionUserId } from '@/lib/auth';
import { setDismissed } from '@/lib/crossGroupIndex';

export const dynamic = 'force-dynamic';

const GROUPS = new Set(['bfmr', 'bg', 'bigsky']);

async function change(req: Request, dismissed: boolean) {
  const uid = await getSessionUserId();
  const b = await req.json().catch(() => null) as { group?: unknown; id?: unknown } | null;
  if (typeof b?.group !== 'string' || !GROUPS.has(b.group) || typeof b.id !== 'string' || !b.id) {
    return new Response('group and id required', { status: 400 });
  }
  return (await setDismissed(uid ?? null, b.group, b.id, dismissed))
    ? Response.json({ ok: true })
    : new Response('no flag on that deal', { status: 404 });
}

// Dismiss the cross-group flag on one deal, at the gap it has now.
export const POST = (req: Request) => change(req, true);
// Restore a dismissed flag.
export const DELETE = (req: Request) => change(req, false);
