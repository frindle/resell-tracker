import { simpleParser } from 'mailparser';
import { parseOrderEmail, htmlToText } from './emailParse.ts';
import { extractOtp } from './bigskyAutoLoginCore.ts';
import { isSiteSender, siteToFromRaw, detectSiteEmail, type DetectDeps, type DetectResult } from './siteAccountEmail.ts';

// The newest Walmart sign-in code in the order inbox, without touching the
// database, so it can be tested on its own (lib/walmartEmailCode.ts wires it).
// The sidecar asks for it after pressing "email me a code" on Walmart's
// sign-in page (sidecar/src/walmartEmailCodeLogin.js). Only mail received after
// that moment counts, and a code is handed out once: its message is deleted
// from the inbox, and its id is remembered in case the delete fails. The code
// is never logged or stored.

// A code mail says so in its subject or body; order mail from Walmart never does.
const CODE_MAIL = /\b(?:sign[- ]?in|log[- ]?in|verification|one[- ]time|passcode|security code|your code)\b/i;

export function isWalmartSender(addresses: readonly string[]): boolean {
  return isSiteSender('walmart', addresses);
}

/** The 6-digit code in a raw Walmart sign-in email, or null for any other mail. Reads addy.io reverse aliases and forwards. */
export async function walmartCodeFromRaw(raw: Buffer | string): Promise<string | null> {
  const parsed = await simpleParser(raw);
  const plain = parsed.text ?? '';
  const text = plain || (typeof parsed.html === 'string' ? htmlToText(parsed.html) : '');
  const p = parseOrderEmail({ subject: parsed.subject ?? '', from: parsed.from?.text ?? '', text });
  if (!isWalmartSender(p.senders)) return null;
  const all = `${p.subject}\n${p.body}`;
  if (!CODE_MAIL.test(all)) return null;
  return extractOtp(all);
}

export type ListedCodeMessage = { id: string; to: string; receivedAt: string };

export type FindCodeDeps = {
  /** Epoch ms: only mail received at or after this counts. */
  since: number;
  /** Addresses (or parts of them) this user's inbox mail is sent to. Empty: any. */
  inboxAddresses: readonly string[];
  list: () => Promise<ListedCodeMessage[]>;
  raw: (id: string) => Promise<Buffer | null>;
  remove: (ids: string[]) => Promise<void>;
  /** Ids already handed out, kept by the caller across requests. */
  used: Set<string>;
};

export type FoundCode = { code: string; receivedAt: string } | null;

export async function findWalmartCode(d: FindCodeDeps): Promise<FoundCode> {
  const mine = (to: string) => {
    if (!d.inboxAddresses.length) return true;
    const t = to.toLowerCase();
    return d.inboxAddresses.some(a => a && t.includes(a.toLowerCase()));
  };
  const fresh = (await d.list())
    .filter(m => !d.used.has(m.id) && mine(m.to) && Date.parse(m.receivedAt) >= d.since)
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  for (const m of fresh) {
    const raw = await d.raw(m.id);
    if (!raw) continue;
    const code = await walmartCodeFromRaw(raw).catch(() => null);
    if (!code) continue;
    d.used.add(m.id);
    await d.remove([m.id]).catch(() => {});
    return { code, receivedAt: m.receivedAt };
  }
  return null;
}

/** `?since=` as epoch ms: digits, or an ISO time. NaN when it is neither. */
export function parseSince(v: string | null): number {
  if (!v) return NaN;
  return /^\d{10,15}$/.test(v) ? Number(v) : Date.parse(v);
}

// ---- Which address does Walmart know this user by? ----
// Generic per-site detection lives in siteAccountEmail.ts; these keep Walmart's API.

export { looksLikeEmail, DETECT_WINDOW_DAYS, type DetectDeps, type DetectResult } from './siteAccountEmail.ts';

export function walmartToFromRaw(raw: Buffer | string): Promise<string[] | null> {
  return siteToFromRaw('walmart', raw);
}

export function detectWalmartEmail(d: DetectDeps): Promise<DetectResult> {
  return detectSiteEmail('walmart', d);
}
