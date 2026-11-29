// Pure scheduling helpers for the SimpleFIN sync: which dates to ask for, and the rolling 24-hour request budget.
import { laDay } from '../dates.ts';
import { DAILY_REQUEST_BUDGET, OVERLAP_DAYS } from './simplefin.ts';

export const INITIAL_BACKFILL_DAYS = 365;
export const MIN_MANUAL_SYNC_GAP_MS = 5 * 60 * 1000;

export function pruneRequestLog(log: number[], now: number): number[] {
  return log.filter(t => now - t < 24 * 3600 * 1000);
}
/** True when `n` more requests fit in the rolling 24 hours. */
export function budgetAllows(log: number[], now: number, n: number): boolean {
  return pruneRequestLog(log, now).length + n <= DAILY_REQUEST_BUDGET;
}

/** Scheduled syncs run once per slot of this many hours, Los Angeles time (00:00, 06:00, 12:00, 18:00). */
export const SCHEDULE_SLOT_HOURS = 6;
const hourFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', hour: '2-digit', hourCycle: 'h23' });

/** The schedule slot an instant falls in: its LA day and the slot's first hour ("2026-11-12T12"). */
export function scheduleSlot(d: Date): string {
  const h = Number(hourFmt.format(d)) % 24;
  return `${laDay(d)}T${String(Math.floor(h / SCHEDULE_SLOT_HOURS) * SCHEDULE_SLOT_HOURS).padStart(2, '0')}`;
}

/**
 * True when a scheduled sync should run now: the last sync (scheduled or manual, stored in the database so a restart
 * does not reset it) was in an earlier slot. A manual sync inside the current slot covers it.
 */
export function scheduledSyncDue(lastSyncAt: Date | null, now: Date): boolean {
  if (!lastSyncAt) return true;
  return lastSyncAt.getTime() < now.getTime() && scheduleSlot(lastSyncAt) !== scheduleSlot(now);
}

/** The feed keeps every account's history back to this day (or INITIAL_BACKFILL_DAYS, whichever is later). */
export const HISTORY_FROM = '2026-01-01';

/** The first day every account's history should reach, for a sync at `now`. */
export function historyStart(now: Date): string {
  const back = new Date(Date.parse(`${laDay(now)}T00:00:00Z`) - INITIAL_BACKFILL_DAYS * 86400000).toISOString().slice(0, 10);
  return back > HISTORY_FROM ? back : HISTORY_FROM;
}

/**
 * Which accounts still need older history, and the range to fetch for them: [from, syncStart), end exclusive (this
 * sync's own window covers the rest). `covered` maps an account's provider id to the first day already fetched for it.
 * An account that was never fetched further back than this sync's short window (connected after the first sync, or
 * stored before histories were kept) needs it.
 */
export function historyGap(covered: Record<string, string>, seen: string[], from: string, syncStart: string): { accountIds: string[]; startDay: string; endDay: string } | null {
  if (from >= syncStart) return null;
  const accountIds = seen.filter(id => !(covered[id] && covered[id] <= from));
  return accountIds.length ? { accountIds, startDay: from, endDay: syncStart } : null;
}

/** The [startDay, endDay) window for a sync. endDay is tomorrow because end-date is exclusive. */
export function syncRange(lastSyncAt: Date | null, now: Date): { startDay: string; endDay: string } {
  const today = laDay(now);
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const endDay = new Date(todayMs + 86400000).toISOString().slice(0, 10);
  const back = lastSyncAt
    ? Math.min(INITIAL_BACKFILL_DAYS, Math.ceil((now.getTime() - lastSyncAt.getTime()) / 86400000) + OVERLAP_DAYS)
    : INITIAL_BACKFILL_DAYS;
  const startDay = new Date(todayMs - back * 86400000).toISOString().slice(0, 10);
  return { startDay, endDay };
}
