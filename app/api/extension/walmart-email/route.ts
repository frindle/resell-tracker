import type { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { verifyExtensionSecret, resolveExtensionUserId } from '@/lib/extensionAuth';
import { fetchWalmartLoginEmail } from '@/lib/walmartEmailCode';

export const dynamic = 'force-dynamic';

// The sidecar's Walmart login asks here for the account email when the setting
// walmart_login_email is empty: the header To of the newest Walmart mail in the
// order inbox. Answers { email } or { email: null, reason }. Same auth as walmart-code.
export async function GET(req: NextRequest) {
  if (!verifyExtensionSecret(req)) return Response.json({ error: 'extension secret missing or invalid' }, { status: 401 });
  const uid = resolveExtensionUserId(req, await getSessionUserId());
  if (uid == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
  try {
    const out = await fetchWalmartLoginEmail(uid);
    if (out.status === 'unavailable') return Response.json({ email: null, reason: out.reason });
    if (out.reason === 'ambiguous') console.log('[walmart-email] Walmart mail went to more than one address; set walmart_login_email');
    return Response.json({ email: out.email, reason: out.reason });
  } catch (e) {
    console.error('[walmart-email] lookup failed:', String(e).slice(0, 160));
    return Response.json({ email: null, reason: 'lookup-failed' }, { status: 502 });
  }
}
