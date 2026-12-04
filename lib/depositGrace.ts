// Deposits post overnight, so nothing may call a deposit missing or short until 48 hours have passed since the group paid,
// counting weekday hours only (America/Los_Angeles; Saturday and Sunday do not count). Pure. Every message that says a deposit
// is missing or short asks this one helper.
export const GRACE_MS = 48 * 3600 * 1000;
const HOUR = 3600 * 1000;
const WEEKDAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short' });
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

const weekend = (ms: number): boolean => { const w = WEEKDAY.format(new Date(ms)); return w === 'Sat' || w === 'Sun'; };

/** The instant a 'YYYY-MM-DD' paid day ends in LA (a date alone has no time, so the clock starts when that day is over). */
export function endOfLaDay(day: string): number {
  let t = Date.parse(`${day}T12:00:00Z`); // 04:00-05:00 on that LA day, on an hour boundary
  if (!Number.isFinite(t)) return NaN;
  while (DAY.format(new Date(t)) === day) t += HOUR;
  return t;
}

/** Weekday milliseconds in [from, to). Hour boundaries are LA day boundaries (whole-hour offset), so a step never crosses midnight. */
function weekdayMs(from: number, to: number): number {
  let total = 0, t = from;
  while (t < to) {
    const next = Math.min(to, (Math.floor(t / HOUR) + 1) * HOUR);
    if (!weekend(t)) total += next - t;
    t = next;
  }
  return total;
}

/** True once 48 weekday hours have passed since `paidAt` (a Date, or a 'YYYY-MM-DD' day: counted from the day's end). No paid time: nothing to wait for. */
export function depositGraceOver(paidAt: Date | string | null | undefined, now: Date): boolean {
  if (paidAt == null) return true;
  const from = typeof paidAt === 'string' ? endOfLaDay(paidAt) : paidAt.getTime();
  if (!Number.isFinite(from)) return true;
  if (now.getTime() - from > 8 * 24 * HOUR) return true; // at most 2 weekend days in 8 days leave 6 weekdays
  return weekdayMs(from, now.getTime()) >= GRACE_MS;
}
