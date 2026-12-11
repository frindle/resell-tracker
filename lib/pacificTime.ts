// US time zones for mail and API stamps that carry a wall-clock time with no offset. Pure, no I/O.

const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hourCycle: 'h23',
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

/** The wall-clock time Pacific shows at this instant, as if it were UTC (ms). */
function pacificWallMs(ms: number): number {
  const p: Record<string, number> = {};
  for (const x of PARTS.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** The instant a Pacific (PST/PDT) wall-clock time happens at; null for an impossible date. A time that occurs twice (fall back) gets the first. */
export function pacificToUtc(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): Date | null {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const chk = new Date(wall);
  if (Number.isNaN(chk.getTime()) || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return null;
  // Two passes settle the offset even next to a DST change.
  let guess = wall + 8 * 3_600_000;
  for (let i = 0; i < 2; i++) guess += wall - pacificWallMs(guess);
  return new Date(guess);
}

/** Fixed abbreviations an email may state. Only the zones listed here are read; anything else is not guessed. */
const OFFSET_HOURS: Record<string, number> = { UTC: 0, GMT: 0, EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7 };

/**
 * A wall-clock time in a stated zone as an instant. "PT" and "ET" follow daylight saving.
 */
export function zonedToUtc(zone: string, y: number, mo: number, d: number, h = 0, mi = 0, s = 0): Date | null {
  const z = zone.toUpperCase();
  if (z === 'PT') return pacificToUtc(y, mo, d, h, mi, s);
  if (z === 'ET') {
    // Eastern wall time is Pacific wall time + 3 h all year (both switch on the same instant, so the gap never changes).
    if (pacificToUtc(y, mo, d, h, mi, s) === null) return null;
    const b = new Date(Date.UTC(y, mo - 1, d, h - 3, mi, s));
    return pacificToUtc(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate(), b.getUTCHours(), b.getUTCMinutes(), b.getUTCSeconds());
  }
  const off = OFFSET_HOURS[z];
  if (off === undefined) return null;
  const t = Date.UTC(y, mo - 1, d, h, mi, s) - off * 3_600_000;
  return Number.isNaN(t) ? null : new Date(t);
}
