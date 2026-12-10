import { prisma, getSetting } from './db';
import { cloudflareCreds, INBOX_MODE_KEY } from './emailCreds';
import { listCloudflareMessages, fetchCloudflareRaw, deleteCloudflareMessages } from './emailCloudflare';
import { findWalmartCode, detectWalmartEmail, type FoundCode, type DetectResult } from './walmartEmailCodeCore';

// Reads Walmart's sign-in code from the Cloudflare order inbox for the sidecar's
// automatic Walmart login (see walmartEmailCodeCore.ts). Off switch: the user's
// setting walmart_auto_login = "off".

export type WalmartCodeResult = { status: 'ok'; found: FoundCode } | { status: 'unavailable'; reason: 'no-cloudflare-inbox' | 'off' };

// Ids of mail whose code was handed out, in case deleting it from the inbox failed.
const used = new Set<string>();

export async function fetchWalmartCode(userId: number | null, since: number): Promise<WalmartCodeResult> {
  const [mode, off] = await Promise.all([getSetting(null, INBOX_MODE_KEY), getSetting(userId, 'walmart_auto_login')]);
  if (off?.value === 'off') return { status: 'unavailable', reason: 'off' };
  const cf = mode?.value === 'cloudflare' ? await cloudflareCreds() : null;
  if (!cf) return { status: 'unavailable', reason: 'no-cloudflare-inbox' };
  const rules = userId == null ? [] : await prisma.senderRule.findMany({ where: { userId }, select: { pattern: true } });
  const found = await findWalmartCode({
    since,
    inboxAddresses: rules.map(r => r.pattern),
    list: () => listCloudflareMessages(cf),
    raw: id => fetchCloudflareRaw(cf, id),
    remove: ids => deleteCloudflareMessages(cf, ids),
    used,
  });
  return { status: 'ok', found };
}

export type WalmartEmailResult = ({ status: 'ok' } & DetectResult) | { status: 'unavailable'; reason: 'no-cloudflare-inbox' };

/** The Walmart account email, derived from the To header of Walmart's own mail. Read-only: nothing is deleted. */
export async function fetchWalmartLoginEmail(userId: number | null): Promise<WalmartEmailResult> {
  const mode = await getSetting(null, INBOX_MODE_KEY);
  const cf = mode?.value === 'cloudflare' ? await cloudflareCreds() : null;
  if (!cf) return { status: 'unavailable', reason: 'no-cloudflare-inbox' };
  const rules = userId == null ? [] : await prisma.senderRule.findMany({ where: { userId }, select: { pattern: true } });
  const r = await detectWalmartEmail({
    now: Date.now(),
    inboxAddresses: rules.map(x => x.pattern),
    list: () => listCloudflareMessages(cf),
    raw: id => fetchCloudflareRaw(cf, id),
  });
  return { status: 'ok', ...r };
}
