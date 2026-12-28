// Resolve a deal link to its clean product URL: offline when the link already
// names its destination, else follow the redirect chain by hand (see
// lib/safeFetch.ts: public hosts only, max 5 hops, 8s cap).
import { cleanUrl, isHttpUrl, isShortlink, resolveLanded, resolveOffline } from './linkClean.ts';
import { fetchFinalUrl } from './safeFetch.ts';

type Deps = { firstRedirect: (u: string) => Promise<string | null>; finalUrl: (u: string) => Promise<string> };
const realDeps: Deps = { firstRedirect: u => fetchFinalUrl(u, { firstRedirectOnly: true }), finalUrl: u => fetchFinalUrl(u) };

export async function resolveDealLink(raw: string, deps: Deps = realDeps): Promise<string> {
  if (!isHttpUrl(raw)) throw new Error('Only http/https URLs allowed');
  const offline = resolveOffline(raw);
  if (offline) return offline;
  try {
    // A shortlink's first hop carries the merchant URL; reading it beats walking the affiliate chain it leads into.
    if (isShortlink(raw)) {
      const next = await deps.firstRedirect(raw);
      const dest = next ? resolveOffline(next) : null;
      if (dest) return dest;
    }
    return resolveLanded(await deps.finalUrl(raw));
  } catch {
    // A blocked or failed chain falls back to the offline scrub; a blocked host is never requested.
    return cleanUrl(raw);
  }
}

const direct = new Map<string, string>();
/** The store page directLink already found for a shortlink; else the link as it is. Never asks the network. */
export const knownDirect = (raw: string): string => direct.get(raw) ?? raw;
/** A shortlink's store page, looked up once and remembered; the shortlink itself when the lookup fails. Any other link comes back as it is. */
export async function directLink(raw: string, deps: Deps = realDeps): Promise<string> {
  if (!isShortlink(raw)) return raw;
  const known = direct.get(raw);
  if (known) return known;
  const url = await resolveDealLink(raw, deps);
  if (isShortlink(url)) return raw;
  if (direct.size >= 2000) direct.delete(direct.keys().next().value as string);
  direct.set(raw, url);
  return url;
}
