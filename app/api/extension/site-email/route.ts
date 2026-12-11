import type { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { verifyExtensionSecret, resolveExtensionUserId } from '@/lib/extensionAuth';
import { fetchSiteLoginEmail } from '@/lib/walmartEmailCode';
import { isSite } from '@/lib/siteAccountEmail';

export const dynamic = 'force-dynamic';

// The sidecar asks here for a store's account email (?site=walmart|costco|amazon)
// when the setting <site>_login_email is empty: the header To of the newest mail
// from that store in the order inbox. Answers { email } or { email: null, reason }.
// Same auth as walmart-code. Addresses are never logged.
export async function GET(req: NextRequest) {
  if (!verifyExtensionSecret(req)) return Response.json({ error: 'extension secret missing or invalid' }, { status: 401 });
  const site = req.nextUrl.searchParams.get('site');
  if (!isSite(site)) return Response.json({ error: 'unknown site' }, { status: 400 });
  const uid = resolveExtensionUserId(req, await getSessionUserId());
  if (uid == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
  try {
    const out = await fetchSiteLoginEmail(site, uid);
    if (out.status === 'unavailable') return Response.json({ email: null, reason: out.reason });
    if (out.reason === 'ambiguous') console.log(`[site-email] ${site} mail went to more than one address; set ${site}_login_email`);
    return Response.json({ email: out.email, reason: out.reason });
  } catch {
    console.error(`[site-email] ${site} lookup failed`);
    return Response.json({ email: null, reason: 'lookup-failed' }, { status: 502 });
  }
}
