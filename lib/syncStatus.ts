/**
 * Reading the ExtensionCommand queue as a status feed.
 *
 * The queue is still the real transport for the Sync Amazon / Walmart / Costco
 * buttons: the app inserts a row, and whichever worker polls first (the
 * headless sidecar for Walmart, or the browser extension for Amazon and Costco) claims
 * it and moves it pending -> running -> done|failed. `result` is a free-form
 * string column written by more than one client, which is why nothing here
 * assumes it parses.
 *
 * Split out of components/SyncStatusIndicator.tsx so it can be tested: the
 * repo's test runner is Node's built-in one with type stripping, which does
 * not handle JSX.
 */

export type ExtCommand = {
  id: number;
  type: string;
  targetBrowser?: string | null;
  payload?: string | null;
  status: string;              // pending | running | done | failed
  result: string | null;
  claimedBy: string | null;
  createdAt: string;
  updatedAt: string;
};

const TYPE_LABELS: Record<string, string> = {
  SYNC_AMAZON: 'Amazon sync',
  SYNC_AMAZON_ORDER: 'Amazon order sync',
  SYNC_WALMART: 'Walmart sync',
  SYNC_WALMART_ORDER: 'Walmart order details',
  SYNC_COSTCO: 'Costco sync',
  SYNC_COSTCO_ORDER: 'Costco order details',
  SYNC_BFMR: 'BFMR sync',
  SYNC_BIGSKY: 'BigSky sync',
  SCRAPE_CBM: 'Cashback rates',
  SCRAPE_MGCP: 'MGCP cards',
  SCRAPE_EGIFT: 'eGift cards',
  FETCH_COSTCO_EGIFT: 'eGift cards',
  SYNC_AMAZON_PAGES: 'Sync Amazon Pages',
  TRACK_AMAZON: 'Track Amazon',
};

/** RUN_PLAN is one type for several jobs: the payload says which. */
const PLAN_LABELS: Record<string, string> = {
  trackCarrier: 'Package tracking',
  amazonPayments: 'Amazon payments',
  costcoReceipts: 'Costco receipts',
  productCheck: 'Amazon stock check',
};

export function commandLabel(type: string, payload?: string | null): string {
  const plan = type === 'RUN_PLAN' ? payload?.match(/"plan":"(\w+)"/)?.[1] : undefined;
  return PLAN_LABELS[plan ?? ''] ?? TYPE_LABELS[type] ?? type.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

export const isActiveCommand = (c: Pick<ExtCommand, 'status'>) => c.status === 'pending' || c.status === 'running';
export const isFinishedCommand = (c: Pick<ExtCommand, 'status'>) => c.status === 'done' || c.status === 'failed';

export const STATUS_WORD: Record<string, string> = {
  pending: 'queued',
  running: 'running',
  done: 'completed',
  failed: 'failed',
};

export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/** A queued row older than this is probably not going to be claimed; offer Cancel. */
export const STALE_QUEUE_MS = 30 * 60 * 1000;

export function isLongQueued(c: Pick<ExtCommand, 'status' | 'createdAt'>, now = Date.now()): boolean {
  return c.status === 'pending' && now - new Date(c.createdAt).getTime() >= STALE_QUEUE_MS;
}

/**
 * One line describing how a command went. The sidecar writes
 * { platform, scraped, imported, updated, skipped, ... } on success and
 * { error, ... } on failure. Anything that doesn't parse is shown as-is
 * rather than dropped -- a status panel that silently hides the one message
 * explaining a failure is worse than no panel.
 */
export function summarizeResult(result: string | null): string | null {
  if (!result) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return result.slice(0, 160);
  }
  // The PATCH route JSON.stringify()s whatever it is given. The sidecar hands
  // it an object, so one parse is enough -- but a caller that stringifies
  // first lands a JSON string inside a JSON string, and one parse leaves a
  // string that still needs unwrapping. Unwrap once rather than printing the
  // raw blob at the reader.
  if (typeof parsed === 'string') {
    const inner = parsed;
    try {
      parsed = JSON.parse(inner);
    } catch {
      return inner.slice(0, 160);
    }
  }
  if (parsed === null || typeof parsed !== 'object') return String(parsed).slice(0, 160);
  const r = parsed as Record<string, unknown>;
  if (typeof r.error === 'string' && r.error) return r.error.slice(0, 160);
  const num = (k: string) => (typeof r[k] === 'number' ? (r[k] as number) : null);
  const bits: string[] = [];
  const imported = num('imported');
  const updated = num('updated');
  const skipped = num('skipped');
  const scraped = num('scraped');
  if (imported !== null) bits.push(`${imported} new`);
  if (updated !== null) bits.push(`${updated} updated`);
  if (skipped !== null) bits.push(`${skipped} unchanged`);
  // SYNC_BFMR's sink reports { accepted } (tracker rows taken) beside scraped.
  const accepted = num('accepted');
  if (!bits.length && accepted !== null) bits.push(scraped !== null ? `${accepted} of ${scraped} rows accepted` : `${accepted} rows accepted`);
  if (!bits.length && scraped !== null) bits.push(`${scraped} scraped`);
  const receipts = num('receiptsLinked');
  if (receipts) bits.push(`${receipts} receipts linked`);
  return bits.length ? bits.join(' · ') : null;
}

/**
 * True when a failed command's result is the sidecar's SessionExpiredError
 * (lib.js: `${site} session expired or not logged in`). loginQueue.js is
 * already running unattended and opens exactly this site's login page on the
 * sidecar's VNC display the moment it sees this state -- the panel uses this
 * to link straight there instead of leaving Penn to find "Connect to
 * sidecar" elsewhere on the page or remember a docker exec command that
 * hasn't been the actual fix in a long time.
 *
 * Also true for poll.js's no-session fast-fail (`no saved ${site} session —
 * run the one-time interactive login ...`): it needs the same fix (log in
 * on the sidecar), and it is what a site's very first sync hits, e.g. BFMR
 * before anyone has logged it in on the sidecar.
 *
 * Keyed on the message text only, never on the command type or site, so
 * every sidecar site (walmart, costco, bfmr) is covered the same way.
 */
const SESSION_ERROR_PATTERNS = [
  /session expired or not logged in/i,
  /no saved \S+ session/i,
];

export function isSessionExpiredResult(result: string | null): boolean {
  const summary = summarizeResult(result);
  return summary != null && SESSION_ERROR_PATTERNS.some(re => re.test(summary));
}

/**
 * True when a failed command's result says the browser extension found a
 * sign-in page (Costco: "Costco sign-in needed - sign in to costco.com in
 * this browser"). Kept apart from isSessionExpiredResult on purpose: that
 * one points at the sidecar's login screen, and this fix is made in the
 * browser instead.
 */
export function isSignInNeededResult(result: string | null): boolean {
  const summary = summarizeResult(result);
  return summary != null && /sign-in needed/i.test(summary);
}

/**
 * The one-line state of the automatic Costco sync for the status panel and
 * the settings page. `nextAt` / `lastAt` are epoch ms (or null), `hours` is
 * the configured interval.
 */
export function costcoAutoSyncLine(
  s: { enabled: boolean; hours: number; inFlight: boolean; waitingForBrowser?: boolean; signInNeeded: boolean; lastAt: number | null; nextAt: number | null },
  now = Date.now(),
): string {
  if (!s.enabled) return 'Costco auto-sync is off';
  if (s.inFlight && s.waitingForBrowser) return 'Costco auto-sync: waiting for the browser to pick it up';
  if (s.inFlight) return 'Costco auto-sync: running now';
  if (s.signInNeeded) return 'Costco auto-sync: sign in to costco.com in the browser (trying once a day)';
  const last = s.lastAt != null ? `last ${relativeTime(new Date(s.lastAt).toISOString(), now)}` : 'not run yet';
  if (s.nextAt == null) return `Costco auto-sync every ${s.hours}h, ${last}`;
  const mins = Math.max(0, Math.round((s.nextAt - now) / 60_000));
  const next = mins < 1 ? 'next any moment' : mins < 90 ? `next in ${mins}m` : `next in ${Math.round(mins / 60)}h`;
  return `Costco auto-sync every ${s.hours}h, ${last}, ${next}`;
}

/**
 * Poll interval used by the corner panel (ms).  The staleness threshold is
 * 3 × this interval:  if no successful poll has occurred within 3 × the
 * poll interval, the panel should consider its data stale and warn the user.
 */
const POLL_INTERVAL_MS = 30_000;
const STALE_THRESHOLD_MS = 3 * POLL_INTERVAL_MS; // 90_000

/**
 * Outcome of the last /api/extension/commands poll.
 */
export type PollOutcome = 'ok' | 'httpError' | 'networkFailure';

/**
 * Result of the staleness check.
 */
export type FeedStaleResult = {
  stale: boolean;
  reason: string | null;
};

/**
 * Determine whether the status feed is stale.
 *
 * @param lastSuccessfulTime  ISO string of the last successful poll (or null
 *                            when the feed has never succeeded).
 * @param currentTime         Current epoch ms (Date.now()).
 * @param lastPollOutcome     The outcome of the most recent poll:
 *                            'ok' | 'httpError' (401/403) | 'networkFailure'.
 *
 * Returns `{stale: true, reason}` when:
 *   - lastSuccessfulTime is null (never succeeded), OR
 *   - lastSuccessfulTime is older than 3 × the poll interval, OR
 *   - lastPollOutcome is 'httpError' or 'networkFailure'.
 *
 * Returns `{stale: false, reason: null}` when the last successful poll was
 * recent enough and the latest outcome was healthy.
 */
export function isFeedStale(
  lastSuccessfulTime: string | null,
  currentTime: number,
  lastPollOutcome: PollOutcome,
): FeedStaleResult {
  // No successful poll ever → stale immediately.
  if (lastSuccessfulTime === null) {
    return {
      stale: true,
      reason: 'status unavailable - session may have expired, reload',
    };
  }

  // Latest poll was an HTTP error (401/403) or network failure → stale.
  if (lastPollOutcome !== 'ok') {
    return {
      stale: true,
      reason: 'status unavailable - session may have expired, reload',
    };
  }

  // Check whether the last successful poll is within the threshold.
  const lastSuccessfulMs = new Date(lastSuccessfulTime).getTime();
  const elapsed = currentTime - lastSuccessfulMs;

  // Exactly at the threshold (elapsed === STALE_THRESHOLD_MS) is stale.
  if (elapsed >= STALE_THRESHOLD_MS) {
    return {
      stale: true,
      reason: 'status unavailable - session may have expired, reload',
    };
  }

  return { stale: false, reason: null };
}

/**
 * Extract the time of the last successful poll from a staleCheck object.
 * Returns null when no successful poll has occurred.
 */
export function lastSuccessfulTime(
  staleCheck: { lastSuccessfulTime: string | null; lastPollOutcome: PollOutcome } | null,
): string | null {
  return staleCheck?.lastSuccessfulTime ?? null;
}

/**
 * Current time as epoch ms.
 */
export function currentTime(): number {
  return Date.now();
}

/**
 * What the corner indicator should show right now: everything still in
 * flight, plus anything that finished recently enough to still be worth
 * seeing, newest first. Returning [] is the normal state -- the panel is
 * meant to be invisible when there is nothing true to say.
 *
 * When a staleCheck option is provided, the function checks whether the
 * feed is stale.  If the feed is stale, pending/running commands are NOT
 * shown (they would be misleading), while finished commands are still shown
 * as before.
 */
const DISMISSED_KEY = 'syncStatusDismissed';
const DISMISSED_MAX = 200;

/** Dismissed command ids saved in the browser, so a closed row stays closed after a reload. */
export function loadDismissed(storage: Pick<Storage, 'getItem'> | null | undefined): Set<number> {
  try {
    const raw = storage?.getItem(DISMISSED_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((n): n is number => Number.isInteger(n)) : []);
  } catch {
    return new Set();
  }
}

export function saveDismissed(storage: Pick<Storage, 'setItem'> | null | undefined, ids: ReadonlySet<number>): void {
  try {
    // Ids only grow, so keep the newest ones.
    const keep = [...ids].sort((a, b) => b - a).slice(0, DISMISSED_MAX);
    storage?.setItem(DISMISSED_KEY, JSON.stringify(keep));
  } catch {
    // Private window or blocked storage: dismissal lasts until reload.
  }
}

export function visibleCommands(
  commands: ExtCommand[],
  opts: {
    now: number;
    dismissed?: ReadonlySet<number>;
    keepFinishedMs: number;
    /** How long a FAILED command stays up (defaults to keepFinishedMs). A
     *  failure is the one row Penn must not miss, so the panel keeps it
     *  longer than a success, until dismissed. */
    keepFailedMs?: number;
    limit?: number;
    staleCheck?: { lastSuccessfulTime: string | null; lastPollOutcome: PollOutcome };
  },
): ExtCommand[] {
  const dismissed = opts.dismissed ?? new Set<number>();

  // Determine staleness from the optional staleCheck.
  const staleCheck = opts.staleCheck;
  let isStale = false;
  if (staleCheck) {
    const result = isFeedStale(
      staleCheck.lastSuccessfulTime,
      opts.now,
      staleCheck.lastPollOutcome,
    );
    isStale = result.stale;
  }

  // A failure is old news once a later run of the same sync has finished
  // fine (Walmart failed on an expired session, then synced after login).
  const supersededFailure = (c: ExtCommand) => c.status === 'failed'
    && commands.some(o => o.type === c.type && o.status === 'done'
      && new Date(o.createdAt).getTime() > new Date(c.createdAt).getTime());

  const active = commands.filter(isActiveCommand);
  const recent = commands.filter(
    c => isFinishedCommand(c)
      && !dismissed.has(c.id)
      && !supersededFailure(c)
      && opts.now - new Date(c.updatedAt).getTime()
        < (c.status === 'failed' ? (opts.keepFailedMs ?? opts.keepFinishedMs) : opts.keepFinishedMs),
  );

  // When the feed is stale, do NOT show pending/running rows.
  const visibleActive = isStale ? [] : active;

  return [...visibleActive, ...recent]
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, opts.limit ?? 4);
}
