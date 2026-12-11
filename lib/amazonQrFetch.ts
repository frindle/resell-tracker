// Server-side download of the QR image from an Amazon "Return request confirmed" email. Guarded: https only,
// Amazon hosts only (re-checked on every redirect, max 3), image types only, 2 MB streamed cap, 10 s timeout.
// Returns null on any failure so the caller falls back to the extension scrape. Never logs the URL.

import { assertPublicUrl, dnsResolver, type Resolver } from './safeFetch.ts';

export const QR_MAX_BYTES = 2 * 1024 * 1024;
export const QR_MAX_REDIRECTS = 3;
export const QR_TIMEOUT_MS = 10_000;
const TYPES = new Set(['image/png', 'image/gif', 'image/jpeg']);

export const QR_BUCKET_HOST = /^trans-qrcode-images-(na|eu|fe)\.s3(\.[a-z0-9-]+)?\.amazonaws\.com$/;

/** The one host rule for the QR image, used for the first URL and every redirect hop: https, no credentials or port,
 * and either Amazon's pinned QR bucket or an amazon.com host. */
export function isAmazonHttpsUrl(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return u.protocol === 'https:' && !u.username && !u.password && !u.port
    && (QR_BUCKET_HOST.test(h) || h === 'amazon.com' || h.endsWith('.amazon.com'));
}

export async function fetchQrImage(url: string, fetchImpl: typeof fetch = fetch, resolve: Resolver = dnsResolver): Promise<Buffer | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), QR_TIMEOUT_MS);
  try {
    let cur: URL;
    try { cur = new URL(url); } catch { return null; }
    for (let hop = 0; hop <= QR_MAX_REDIRECTS; hop++) {
      if (!isAmazonHttpsUrl(cur)) return null;
      await assertPublicUrl(cur.href, resolve); // a host that resolves to a private address throws (caught below: null)
      const res = await fetchImpl(cur.href, { redirect: 'manual', signal: ctl.signal });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) return null;
        try { cur = new URL(loc, cur); } catch { return null; }
        continue;
      }
      if (!res.ok) return null;
      const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      if (!TYPES.has(type)) return null;
      const len = Number(res.headers.get('content-length'));
      if (Number.isFinite(len) && len > QR_MAX_BYTES) return null;
      if (!res.body) return null;
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > QR_MAX_BYTES) { await reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
      }
      return total > 0 ? Buffer.concat(chunks) : null;
    }
    return null; // too many redirects
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
