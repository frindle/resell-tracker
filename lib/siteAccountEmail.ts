import { simpleParser } from 'mailparser';

// Which address does a store know this user by? Derived from the header To
// (parsed, not the envelope) of the store's own mail in the order inbox, so
// forwarded mail still shows the original account address. Detection only;
// addresses are never logged or put in errors by callers.
//
// Settings per site: `<site>_login_email` (manual override, always wins) and
// `<site>_login_email_detected` (cache).

export const SITE_DOMAINS = {
  walmart: 'walmart.com',
  costco: 'costco.com',
  amazon: 'amazon.com',
} as const;
export type Site = keyof typeof SITE_DOMAINS;

export function isSite(v: unknown): v is Site {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(SITE_DOMAINS, v);
}

export function siteSettingKeys(site: Site): { override: string; detected: string } {
  return { override: `${site}_login_email`, detected: `${site}_login_email_detected` };
}

/** True when a From address is on the site's domain or one of its subdomains (not a lookalike). */
export function isSiteSender(site: Site, addresses: readonly string[]): boolean {
  const d = SITE_DOMAINS[site];
  return addresses.some(a => {
    const t = a.trim().toLowerCase();
    const at = t.lastIndexOf('@');
    if (at < 1) return false;
    const host = t.slice(at + 1);
    return host === d || host.endsWith('.' + d);
  });
}

const DAY_MS = 86_400_000;
export const DETECT_WINDOW_DAYS = 90;
const DETECT_MAX_MESSAGES = 60;
const EMAIL_SHAPE = /^[a-z0-9._%+'-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

export function looksLikeEmail(a: string): boolean {
  return a.length <= 254 && EMAIL_SHAPE.test(a);
}

/** Valid, lower-cased header To addresses of a raw message if it is from the site, else null. */
export async function siteToFromRaw(site: Site, raw: Buffer | string): Promise<string[] | null> {
  const parsed = await simpleParser(raw);
  const from = (parsed.from?.value ?? []).map(v => v.address ?? '');
  if (!isSiteSender(site, from)) return null;
  const to = parsed.to ? (Array.isArray(parsed.to) ? parsed.to : [parsed.to]) : [];
  const out = to.flatMap(t => t.value.map(v => (v.address ?? '').trim().toLowerCase())).filter(looksLikeEmail);
  return [...new Set(out)];
}

export type ListedMessage = { id: string; to: string; receivedAt: string };
export type DetectDeps = {
  now: number;
  inboxAddresses: readonly string[];
  list: () => Promise<ListedMessage[]>;
  raw: (id: string) => Promise<Buffer | null>;
};
export type DetectResult = { email: string | null; reason: 'found' | 'none' | 'ambiguous' };

export async function detectSiteEmail(site: Site, d: DetectDeps): Promise<DetectResult> {
  const mine = (to: string) => {
    if (!d.inboxAddresses.length) return true;
    const t = to.toLowerCase();
    return d.inboxAddresses.some(a => a && t.includes(a.toLowerCase()));
  };
  const msgs = (await d.list())
    .filter(m => mine(m.to) && Number.isFinite(Date.parse(m.receivedAt)))
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))
    .slice(0, DETECT_MAX_MESSAGES);
  const cutoff = d.now - DETECT_WINDOW_DAYS * DAY_MS;
  let newest: string[] | null = null;
  const recent = new Set<string>();
  for (const m of msgs) {
    const old = Date.parse(m.receivedAt) < cutoff;
    if (old && newest) break;
    const raw = await d.raw(m.id);
    if (!raw) continue;
    const to = await siteToFromRaw(site, raw).catch(() => null);
    if (!to || !to.length) continue;
    if (!newest) newest = to;
    if (!old) to.forEach(a => recent.add(a));
  }
  const seen = recent.size ? recent : new Set(newest ?? []);
  if (seen.size > 1) return { email: null, reason: 'ambiguous' };
  const [only] = [...seen];
  return only ? { email: only, reason: 'found' } : { email: null, reason: 'none' };
}

/** The address to use: manual override, else cached detection, else null. */
export function pickSiteEmail(settings: Record<string, unknown>, site: Site): string | null {
  const k = siteSettingKeys(site);
  const v = String(settings[k.override] ?? '').trim() || String(settings[k.detected] ?? '').trim();
  return v || null;
}
