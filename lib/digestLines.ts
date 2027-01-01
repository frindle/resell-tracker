// Lines for the "Resell" section of the daily homelab digest email.
//
// The ollama-queue on Unraid sends one digest email a day (05:07, covering the
// day before). Apps add their own section by POSTing lines to
// /api/digest-lines. lib/digestRunner.ts counts from the DB and runs the
// timer; this file builds the lines, works out LA calendar days and makes the
// POST (with fetch passed in, so it is testable without a network).
//
// Only what needs the owner is sent: ALERT lines (lib/orderActionLines.ts, time-sensitive, payout, bank audit...) and the
// purchase-limit reset lines (lib/resetLines.ts). A quiet day sends no lines at all. No order numbers, addresses or amounts.
// The queue turns away the whole POST if any line looks private (an @, a
// currency sign or word, an amount with cents, six digits in a row), so a line
// that would trip that is rewritten or dropped here rather than failing the day.

import { MAX_LINE_CHARS, lineLooksPrivate, cutLine } from './digestPrivate.ts';
import { la, shiftDay, laMidnight } from './laDay.ts';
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
  /** Money missing lines, only while Pushover does not work (lib/moneyAlerts.ts moneyFallback): first, since nothing else told the owner. */
  moneyMissing?: string[];
  /** Cards CardCenter still has reported as a problem (lib/cardcenterIssue.ts), with how many files are on the card. */
  cardIssues?: { orderId: number; files: number }[];
  /** Bank-link audit (lib/books/bank/audit.ts): open unexplained charges and other problems, counts only. Nothing is said when both are 0. */
  bankAudit?: { unexplained: number; problems: number };
  /** Budget categories over their limit this month (lib/budget/alertsRun.ts), a count only. */
  budget?: { over: number };
  /** Cards that passed their yearly spending limit this week (lib/cardSpendDb.ts), a count only. */
  cardsOver?: number;
  triage?: { found: number; ignore: number; ingest: number; review: number };
};

export { MAX_LINE_CHARS, lineLooksPrivate, laMidnight };
export const MAX_LINES = 10;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A line that starts with this needs the owner to act; the email shows those first. */
export const ALERT_PREFIX = 'ALERT ';

export function buildDigestLines(c: DigestCounts): { lines: string[]; needsYou: boolean } {
  // Action lines: each starts with "ALERT " and needs the owner.
  const alerts: string[] = [...(c.moneyMissing ?? []), ...(c.timeSensitive ? timeSensitiveLines(c.timeSensitive.items, c.timeSensitive.now) : [])];
  for (const i of c.cardIssues ?? []) {
    alerts.push(`${ALERT_PREFIX}#${i.orderId}: CardCenter reported a problem with a card. ${i.files ? `${plural(i.files, 'file')} attached there` : 'Attach a card image and the receipt there'}; check its code and balance.`);
  }
  for (const l of c.actions ? buildActionLines(c.actions) : []) if (l.startsWith(ALERT_PREFIX)) alerts.push(l);
  const riskLine = c.expiryRisks ? riskDigestLine(c.expiryRisks) : null;
  if (riskLine) alerts.push(riskLine);
  if (c.pastShipBy > 0) alerts.push(`${ALERT_PREFIX}${plural(c.pastShipBy, 'order')} past the ship-by date with no tracking.`);
  alerts.push(...(c.payout?.lines ?? []));
  if (c.bankAudit && (c.bankAudit.unexplained > 0 || c.bankAudit.problems > 0)) {
    alerts.push(`${ALERT_PREFIX}Bank audit: ${plural(c.bankAudit.unexplained, 'unexplained charge')}, ${plural(c.bankAudit.problems, 'link problem')}.`);
  }

  const alertLines = alerts.map(cutLine).filter(l => !lineLooksPrivate(l)).slice(0, MAX_LINES);
  const counted = [...alertLines];
  if (c.budget && c.budget.over > 0) counted.push(...[`Budget: ${plural(c.budget.over, 'category', 'categories')} over the limit this month.`].filter(l => !lineLooksPrivate(l)));
  if (c.cardsOver) counted.push(`Cards: ${plural(c.cardsOver, 'card')} passed the yearly spending limit this week.`);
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
