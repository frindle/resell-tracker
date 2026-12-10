import type { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { verifyExtensionSecret, resolveExtensionUserId } from '@/lib/extensionAuth';
import { fetchWalmartCode } from '@/lib/walmartEmailCode';
import { parseSince } from '@/lib/walmartEmailCodeCore';

export const dynamic = 'force-dynamic';

// The sidecar's automatic Walmart login asks here for the sign-in code Walmart
// emailed after it pressed "send code". GET ?since=<epoch ms or ISO time>.
// Answers { code, receivedAt } or { code: null }; a code is handed out once.
export async function GET(req: NextRequest) {
  if (!verifyExtensionSecret(req)) return Response.json({ error: 'extension secret missing or invalid' }, { status: 401 });
  const uid = resolveExtensionUserId(req, await getSessionUserId());
  if (uid == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const since = parseSince(req.nextUrl.searchParams.get('since'));
  if (!Number.isFinite(since)) return Response.json({ error: 'since is required' }, { status: 400 });
  try {
    const out = await fetchWalmartCode(uid, since);
    if (out.status === 'unavailable') return Response.json({ code: null, reason: out.reason });
    return Response.json(out.found ?? { code: null });
  } catch (e) {
    console.error('[walmart-code] lookup failed:', String(e).slice(0, 160));
    return Response.json({ code: null, reason: 'lookup-failed' }, { status: 502 });
  }
}
