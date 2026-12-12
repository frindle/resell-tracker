// Lines for the "Resell" section of the daily homelab digest email.
//
// The ollama-queue on Unraid sends one digest email a day (05:07, covering the
// day before). Apps add their own section by POSTing lines to
// /api/digest-lines. lib/digestRunner.ts counts from the DB and runs the
// timer; this file builds the lines, works out LA calendar days and makes the
// POST (with fetch passed in, so it is testable without a network).
//
// The lines are counts, plus the product names and times of purchase limits
// that reset that morning (lib/resetLines.ts), and up to three lines on top for orders that need action
// (lib/orderActionLines.ts: internal order ids, group names and ages): no order numbers, addresses or amounts.
// The queue turns away the whole POST if any line looks private (an @, a
// currency sign or word, an amount with cents, six digits in a row), so a line
// that would trip that is rewritten or dropped here rather than failing the day.

import { MAX_LINE_CHARS, lineLooksPrivate, cutLine } from './digestPrivate.ts';
import { la, shiftDay, laMidnight } from './laDay.ts';
import { triageDigestLine } from './inboxTriage.ts';
import { buildActionLines } from './orderActionLines.ts';
import { actionTotal, type ActionGroups } from './orderActions.ts';
import { riskDigestLine, type CommitmentRisk } from './commitmentExpiryRisk.ts';
import { timeSensitiveLines, type TimeSensitiveItem } from './timeSensitive.ts';
import { buildResetLines, RESET_LINE_BUDGET, type ResetOrder } from './resetLines.ts';

export type DigestCounts = {
  /** Orders created that day, by platform (cancelled ones left out). */
  ordersAdded: Record<string, number>;
  /** Of those, how many still have no card set. */
  addedWithoutCard: number;
  /** Order sync runs that day, and orders they created or updated. */
  syncRuns: number;
  syncOrdersChanged: number;
  /** Gift cards submitted to CardCenter that day. */
  cardsSubmitted: number;
  /** Now: orders with a ship-by date and no tracking, and how many are past it. */
  waitingToShip: number;
  pastShipBy: number;
  /** Now: API errors not yet opened on /api-errors. */
  unseenErrors: number;
  /**
   * The orders whose purchase limits could reset on the day after `day`
   * (lib/resetLines.ts): the lines for LA day D are read on D+1, so these are
   * the resets that happen on the morning they are read.
   */
  resets?: { day: string; orders: ResetOrder[] };
  /** Now: orders that need a person (lib/orderActions.ts). The section is left out when there are none. */
  actions?: ActionGroups;
  /** Now: open commitments/reservations at risk of missing their deadline (lib/commitmentExpiryRisk.ts), counts only. */
  expiryRisks?: CommitmentRisk[];
  /** Inbox triage: ignore = auto-dismissed that day, ingest = auto-queued for a parser that day, review = all still undecided. found is their sum (lib/inboxTriage.ts). */
  /** BG payout watcher (lib/bgPayoutWatch.ts): alert lines (start "ALERT ") and routine notes. */
  payout?: { lines: string[]; notes?: string[]; alert: boolean };
  /** Short pays and cheaper-commitment fills still open to dispute (lib/timeSensitive.ts): the first lines of the digest, soonest deadline first. */
  timeSensitive?: { items: TimeSensitiveItem[]; now: Date };
  /** Bank-link audit (lib/books/bank/audit.ts): open unexplained charges and other problems, counts only. Nothing is said when both are 0. */
  bankAudit?: { unexplained: number; problems: number };
  triage?: { found: number; ignore: number; ingest: number; review: number };
};

export { MAX_LINE_CHARS, lineLooksPrivate, laMidnight };
export const MAX_LINES = 10;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A line that starts with this needs the owner to act; the email shows those first and the rest under "Routine". */
export const ALERT_PREFIX = 'ALERT ';

/**
 * Joins routine parts with "; " into at most `maxLines` lines of at most 200 characters, each ending in a period.
 * A part the queue would refuse is skipped; parts that do not fit are dropped from the end.
 */
function packRoutine(parts: string[], maxLines: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const raw of parts) {
    const part = raw.replace(/\.$/, '');
    if (lineLooksPrivate(cutLine(`${part}.`))) continue;
    const joined = cur ? `${cur}; ${part}` : part;
    if (!cur || Array.from(`${joined}.`).length <= MAX_LINE_CHARS) { cur = joined; continue; }
    out.push(`${cur}.`);
    if (out.length >= maxLines) return out;
    cur = part;
  }
  if (cur && out.length < maxLines) out.push(`${cur}.`);
  return out.map(cutLine).filter(l => !lineLooksPrivate(l));
}

export function buildDigestLines(c: DigestCounts): { lines: string[]; needsYou: boolean } {
  // Action lines: each starts with "ALERT " and needs the owner.
  const alerts: string[] = c.timeSensitive ? timeSensitiveLines(c.timeSensitive.items, c.timeSensitive.now) : [];
  const reviewLines: string[] = [];
  for (const l of c.actions ? buildActionLines(c.actions) : []) (l.startsWith(ALERT_PREFIX) ? alerts : reviewLines).push(l);
  const riskLine = c.expiryRisks ? riskDigestLine(c.expiryRisks) : null;
  if (riskLine) alerts.push(riskLine);
  if (c.pastShipBy > 0) alerts.push(`${ALERT_PREFIX}${plural(c.pastShipBy, 'order')} past the ship-by date with no tracking.`);
  alerts.push(...(c.payout?.lines ?? []));
  if (c.bankAudit && (c.bankAudit.unexplained > 0 || c.bankAudit.problems > 0)) {
    alerts.push(`${ALERT_PREFIX}Bank audit: ${plural(c.bankAudit.unexplained, 'unexplained charge')}, ${plural(c.bankAudit.problems, 'link problem')}.`);
  }
  const triage = c.triage ? triageDigestLine(c.triage) : null;

  // Routine parts, in the order they matter, packed into at most two lines (review lines count as routine).
  const parts: string[] = [];
  const added = Object.entries(c.ordersAdded).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = added.reduce((s, [, n]) => s + n, 0);
  if (total === 0) {
    parts.push('No new orders');
  } else {
    const by = added.length > 1 ? ` (${added.map(([p, n]) => `${p} ${n}`).join(', ')})` : ` (${added[0][0]})`;
    const detailed = `${plural(total, 'new order')}${by}`;
    // A platform name the queue would refuse costs the breakdown, not the count. Tested as sent (cut).
    parts.push(lineLooksPrivate(cutLine(`${detailed}.`)) ? plural(total, 'new order') : detailed);
  }
  if (c.addedWithoutCard > 0) parts.push(`${plural(c.addedWithoutCard, 'new order')} with no card set`);
  if (c.syncRuns > 0) parts.push(`${plural(c.syncRuns, 'sync')} updated ${plural(c.syncOrdersChanged, 'order')}`);
  if (c.cardsSubmitted > 0) parts.push(`${plural(c.cardsSubmitted, 'gift card')} submitted to CardCenter`);
  if (c.waitingToShip > 0) parts.push(`${c.waitingToShip} waiting on tracking`);
  if (c.unseenErrors > 0) parts.push(`${plural(c.unseenErrors, 'unread API error')}`);
  if (triage) parts.push(triage.replace(/^Inbox/, 'inbox').replace(/\.$/, ''));
  parts.push(...(c.payout?.notes ?? []));
  const reviews = reviewLines.map(cutLine).filter(l => !lineLooksPrivate(l)).slice(0, 1);
  const routine = [...reviews, ...packRoutine(parts, 2 - reviews.length)];

  const alertLines = alerts.map(cutLine).filter(l => !lineLooksPrivate(l)).slice(0, MAX_LINES - routine.length);
  const counted = [...alertLines, ...routine];
  if (c.resets) counted.push(...buildResetLines(c.resets.day, c.resets.orders, Math.min(RESET_LINE_BUDGET, MAX_LINES - counted.length)));

  // Cut, then test: the queue tests the line it receives, and a cut can end on a refused word ("…Eurostar" -> "…Eur").
  const out = counted.slice(0, MAX_LINES);
  // needs_you is true exactly when an ALERT line is sent.
  return { lines: out, needsYou: out.some(l => l.startsWith(ALERT_PREFIX)) };
}

/** The LA calendar day `daysBack` days before `now`, as [start, end). */
export function dayWindow(now: Date, daysBack: number): { day: string; start: Date; end: Date } {
  const day = shiftDay(la(now).day, -daysBack);
  return { day, start: laMidnight(day), end: laMidnight(shiftDay(day, 1)) };
}

/**
 * Which days to post on a tick (as days back). Today, always. Yesterday too
 * until the 05:07 digest run has read it, so it reports the final counts.
 */
export function daysToPost(now: Date, digestHour = 6): number[] {
  return la(now).hour < digestHour ? [1, 0] : [0];
}

export type PostResult = { result: 'sent' | 'skipped' | 'failed'; status?: number; error?: string };

const LINK_BASE_RE = /^https?:\/\/[A-Za-z0-9.-]{1,80}(?::\d{1,5})?$/;

/** The queue's link fields for DIGEST_LINK_BASE, or none when it is unset or not a bare http(s) origin. */
export function digestLinkFields(raw: string | undefined): { link_base?: string; id_path?: string } {
  const base = (raw ?? '').trim().replace(/\/$/, '');
  return LINK_BASE_RE.test(base) ? { link_base: base, id_path: '/orders/{id}' } : {};
}

/**
 * One POST, 10 s timeout, no retry (the next hourly tick re-sends anyway).
 * Skipped, not failed, when the env isn't set, on 404 (a queue without the
 * route) and on 503 (the queue has no key yet).
 */
export async function postDigestLines(
  day: string,
  lines: string[],
  needsYou: boolean,
  env: { url?: string; token?: string; linkBase?: string } = { url: process.env.DIGEST_QUEUE_URL, token: process.env.DIGEST_QUEUE_TOKEN, linkBase: process.env.DIGEST_LINK_BASE },
  fetchFn: typeof fetch = fetch,
): Promise<PostResult> {
  if (!env.url || !env.token) return { result: 'skipped' };
  try {
    const res = await fetchFn(`${env.url.replace(/\/+$/, '')}/api/digest-lines`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'resell', day, lines, needs_you: needsYou, ...digestLinkFields(env.linkBase) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { result: 'sent', status: res.status };
    if (res.status === 404 || res.status === 503) return { result: 'skipped', status: res.status };
    let error = '';
    try { error = (await res.text()).slice(0, 200); } catch { /* body unreadable */ }
    return { result: 'failed', status: res.status, error };
  } catch (e) {
    return { result: 'failed', error: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  }
}
