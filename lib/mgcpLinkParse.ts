// Browser-safe parse/mask helpers for MyGiftCardsPlus card links. The link
// carries the card's access token, so it is a secret: the display mask is fixed.

const UBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AMAZON_ID = /^[A-Za-z0-9_-]{6,64}$/;

export function maskMgcpLink(normalized?: string): string {
  return normalized?.startsWith('https://www.uber.com/') ? 'Uber gift card •••'
    : normalized?.startsWith('https://www.amazon.com/') ? 'Amazon gift card •••' : 'MGCP card •••';
}

export function parseMgcpLink(
  raw: string,
): { ok: true; normalized: string } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'protocol-not-https' };
  const uber = url.hostname === 'www.uber.com';
  const amazon = url.hostname === 'www.amazon.com';
  if (url.hostname !== 'www.mygiftcardsplus.com' && !uber && !amazon) return { ok: false, error: 'host-mismatch' };
  if (url.username || url.password) return { ok: false, error: 'host-mismatch' };
  if (amazon) {
    // An Amazon eGift page (/gc/n/<id>): behind the owner's Amazon login, read by the Chrome extension.
    const id = /^\/gc\/n\/([^/]+)$/.exec(url.pathname)?.[1];
    if (!id || !AMAZON_ID.test(id)) return { ok: false, error: 'path-mismatch' };
    return { ok: true, normalized: `https://www.amazon.com/gc/n/${id}` };
  }
  if (uber) {
    // Uber's gift-card receipt link: the transaction id is the whole secret.
    if (url.pathname !== '/gifts/redeem') return { ok: false, error: 'path-mismatch' };
    const id = url.searchParams.get('transactionId');
    if (!id || !UBER_ID.test(id)) return { ok: false, error: 'missing-token' };
    return { ok: true, normalized: `https://www.uber.com/gifts/redeem?transactionId=${id.toLowerCase()}&productType=giftcard` };
  }
  if (url.pathname !== '/card') return { ok: false, error: 'path-mismatch' };
  const c = url.searchParams.get('c');
  if (!c) return { ok: false, error: 'missing-token' };
  // Normalise to just the token so equivalent links dedupe.
  const out = new URL('https://www.mygiftcardsplus.com/card');
  out.searchParams.set('c', c);
  return { ok: true, normalized: out.toString() };
}

// Split pasted text (newlines/whitespace/commas) into candidate link strings.
export function splitMgcpLinks(text: string): string[] {
  return text.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}
