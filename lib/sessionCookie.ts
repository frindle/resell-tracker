// Checks the resell_uid cookie the way lib/auth.ts signs it: "<id>.<hex HMAC-SHA256 of id>" when
// SESSION_SECRET is set, a bare id otherwise (LAN-only default). Web Crypto only, so it runs in proxy.ts.
// Needs no database: it proves the cookie was issued by this app, not that the user still exists.

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verifySessionCookie(value: string | undefined, secret: string | undefined): Promise<boolean> {
  if (!value) return false;
  if (!secret) return true; // unsigned mode: presence is all the proxy can check
  const dot = value.indexOf('.');
  if (dot <= 0) return false;
  const idPart = value.slice(0, dot);
  if (!/^\d+$/.test(idPart)) return false;
  const sig = fromHex(value.slice(dot + 1));
  if (!sig) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, sig as BufferSource, new TextEncoder().encode(idPart));
}

// Creating a user: open only for first-run setup (no users yet); afterwards a signed-in user is needed.
export function mayCreateUser(sessionUid: number | null, userCount: number): boolean {
  return sessionUid != null || userCount === 0;
}
