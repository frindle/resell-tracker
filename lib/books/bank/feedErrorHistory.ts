// Record of SimpleFIN problems over time, what an act.* problem probably left out, and the counts-only sync log line.
// Pure, no I/O. Stored in a user setting (no schema change).
import { leftoverCents } from './closed.ts';
import type { FeedError } from './types.ts';

export const HISTORY_DAYS = 30;
const DAY_MS = 86_400_000;
export const ERROR_HISTORY_KEY = 'bank.simplefin.errorHistory';

export type HistoryEntry = {
  code: string; accountId: string | null; connId: string | null; connName: string | null;
  firstSeenAt: string; lastSeenAt: string; clearedAt: string | null;
};

const same = (h: HistoryEntry, e: FeedError) => h.code === e.code && h.accountId === e.accountId && (h.accountId != null || h.connId === e.connId);

/** Fold this sync's problems into the history: open ones get lastSeenAt, new ones start, ones that went away are cleared; cleared entries older than 30 days go. */
export function updateHistory(prev: HistoryEntry[], errors: FeedError[], now: Date): HistoryEntry[] {
  const iso = now.toISOString();
  const out: HistoryEntry[] = [];
  const used = new Set<HistoryEntry>();
  for (const e of errors) {
    const open = prev.find(h => h.clearedAt == null && !used.has(h) && same(h, e));
    if (open) { used.add(open); out.push({ ...open, connName: e.connName ?? open.connName, lastSeenAt: iso }); continue; }
    out.push({ code: e.code, accountId: e.accountId, connId: e.connId, connName: e.connName ?? null, firstSeenAt: e.firstSeenAt ?? iso, lastSeenAt: iso, clearedAt: null });
  }
  const cutoff = now.getTime() - HISTORY_DAYS * DAY_MS;
  for (const h of prev) {
    if (used.has(h)) continue;
    if (h.clearedAt == null) out.push({ ...h, clearedAt: iso });
    else if (new Date(h.clearedAt).getTime() >= cutoff) out.push(h);
  }
  return out;
}

export function parseHistory(raw: string | null | undefined): HistoryEntry[] {
  try {
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter(h => h && typeof h.code === 'string' && typeof h.firstSeenAt === 'string') : [];
  } catch { return []; }
}

export type Row = { postedDate: string; amountCents: number; pending: boolean };
export type Unaccounted = { cents: number; since: string };

/**
 * About how much money the problem account's missing rows would be: the balance change since the last clean balance, minus the
 * settled rows we hold since then. Balances and rows are both signed from the holder's view (a card that owes is negative, a
 * charge is negative), so one formula serves credit and bank accounts. Reuses leftoverCents for "baseline plus rows after it".
 * Null with no baseline, no current balance, or under $1.
 */
export function unaccountedSince(
  baseline: { balanceCents: number; date: string } | null,
  current: { balanceCents: number | null; balanceDate: string | null },
  rows: Row[],
): Unaccounted | null {
  if (!baseline || current.balanceCents == null || !current.balanceDate || current.balanceDate <= baseline.date) return null;
  const upToNow = rows.filter(r => r.postedDate <= current.balanceDate!);
  const expected = leftoverCents(baseline.balanceCents, baseline.date, upToNow);
  if (expected == null) return null;
  const gap = current.balanceCents - expected;
  return Math.abs(gap) < 100 ? null : { cents: gap, since: baseline.date };
}

/** One counts-only line per sync: only known-shaped codes ever reach it. */
export function syncLogLine(accounts: number, errors: { code: string }[]): string {
  const codes = [...new Set(errors.map(e => (/^[a-z]{1,8}(\.[a-z]{1,24})?$/.test(e.code) ? e.code : 'other')))].sort();
  return `[bank-sync] accounts=${accounts} errors=${errors.length}${codes.length ? ` codes=${codes.join(',')}` : ''}`;
}
