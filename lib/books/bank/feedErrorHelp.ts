// What a SimpleFIN problem means and what to do about it. Pure, no I/O.
// Codes per https://www.simplefin.org/protocol.html: act.missingdata / act.failed (try again later), con.* (a
// connection needs attention at the bridge), gen.auth (access to SimpleFIN itself is revoked or broken).
import { laDay } from '../dates.ts';
import type { FeedError } from './types.ts';

export const DEFAULT_BRIDGE = 'https://bridge.simplefin.org';
/** An act.* problem that has lasted this many days stops being "try again later". */
export const PERSIST_DAYS = 3;
const DAY_MS = 86_400_000;

/** Scheme and host of the stored access URL, nothing else: it carries credentials and a path. Falls back to the public bridge. */
export function bridgeOrigin(accessUrl: string | null | undefined): string {
  if (!accessUrl) return DEFAULT_BRIDGE;
  try {
    const u = new URL(accessUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return DEFAULT_BRIDGE;
    return `${u.protocol}//${u.host}`;
  } catch { return DEFAULT_BRIDGE; }
}

const keyOf = (e: FeedError) => `${e.code}|${e.accountId ?? e.connId ?? ''}`;

/** Stamp each error with when it was first seen: kept from the previous sync while it persists, now when new. Cleared errors are simply not in `next`. */
export function carryFirstSeen(prev: FeedError[], next: FeedError[], now: Date): FeedError[] {
  const old = new Map<string, string>();
  for (const p of prev) if (p.firstSeenAt && !old.has(keyOf(p))) old.set(keyOf(p), p.firstSeenAt);
  return next.map(e => ({ ...e, firstSeenAt: old.get(keyOf(e)) ?? now.toISOString() }));
}

export type HelpAccount = { providerAccountId: string; name: string; last4: string | null; orgName: string | null };
export type ErrorHelp = {
  code: string; who: string; meaning: string; action: string;
  since: string | null; days: number | null;
  link: { url: string; label: string } | null;
};

function accountLabel(a: HelpAccount): string {
  const base = a.orgName && !a.name.includes(a.orgName) ? `${a.orgName} ${a.name}` : a.name;
  return a.last4 && !base.includes(a.last4) ? `${base} ····${a.last4}` : base;
}

export function feedErrorHelp(e: FeedError, accounts: HelpAccount[], bridge: string, now: Date): ErrorHelp {
  const acct = e.accountId ? accounts.find(a => a.providerAccountId === e.accountId) : undefined;
  const bank = e.connName?.trim() || acct?.orgName || null;
  const who = acct ? accountLabel(acct) : e.accountId ? `an account${bank ? ` at ${bank}` : ''}` : bank ?? 'a bank';
  const first = e.firstSeenAt ? new Date(e.firstSeenAt) : null;
  const ok = first && !Number.isNaN(first.getTime());
  const days = ok ? Math.max(0, Math.floor((now.getTime() - first.getTime()) / DAY_MS)) : null;
  const since = ok ? laDay(first) : null;
  const signIn = { url: bridge, label: 'Open SimpleFIN Bridge' };
  const base = { code: e.code, who, since, days };
  const family = e.code.split('.')[0];

  if (e.code.startsWith('gen.auth')) {
    return { ...base, meaning: 'SimpleFIN access was revoked or is broken.', action: 'Make a new Setup Token at the bridge, then click Disconnect on this page (saved accounts and transactions stay) and paste the new Setup Token.', link: { url: `${bridge}/simplefin/create`, label: 'Make a new Setup Token' } };
  }
  if (family === 'con') {
    const name = bank ?? 'this bank';
    return { ...base, meaning: e.code === 'con.auth' ? `${name} needs you to sign in again.` : `The connection to ${name} has a problem.`, action: `Sign in again for ${name} at SimpleFIN Bridge.`, link: signIn };
  }
  if (family === 'act') {
    const meaning = 'The bank sent SimpleFIN an incomplete list.';
    const retry = 'SimpleFIN says to try again later; the next sync retries this account on its own.';
    if (days != null && days >= PERSIST_DAYS) {
      return { ...base, meaning, action: `Still failing after ${days} days: sign in at SimpleFIN Bridge and reconnect ${bank ?? 'this bank'}.`, link: signIn };
    }
    return { ...base, meaning, action: retry, link: null };
  }
  return { ...base, meaning: e.msg || 'SimpleFIN reported a problem.', action: 'Check the bridge for details.', link: signIn };
}
