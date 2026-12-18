// Daily REFRESH_PORTAL_RATES for the browser extension, and how old a portal
// rate is. Pure (no imports), unit tested; lib/portalRefreshQueue.ts does the
// database side.

export const REFRESH_PORTAL_RATES = 'REFRESH_PORTAL_RATES';
export const PORTAL_STALE_DAYS = 7;
export const PORTAL_REFRESH_EVERY_MS = 86_400_000;
export const PORTAL_REFRESH_RETRY_MS = 24 * 3_600_000;
/** A running command not touched for this long is treated as dead. */
export const PORTAL_RUNNING_STALE_MS = 30 * 60_000;

export type PortalRefreshRow = { status: string; createdAt: number; updatedAt: number };

export function portalRefreshPayload(merchants: readonly string[]): { merchants: string[] } {
  return { merchants: [...new Set(merchants.map(m => m.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)) };
}

/**
 * Queue one when none is waiting or running, and the last one is over a day
 * old (a failed one: over a day), or there never was one. `last` is the newest
 * REFRESH_PORTAL_RATES row of any status.
 */
export function shouldQueuePortalRefresh(now: number, merchants: readonly string[], last: PortalRefreshRow | null, inFlight: boolean): boolean {
  if (inFlight || merchants.length === 0) return false;
  if (!last) return true;
  // A running row whose extension died never reports back: it counts as failed once past the in-flight window.
  const dead = last.status === 'running' && now - last.updatedAt >= PORTAL_RUNNING_STALE_MS;
  if (last.status === 'running' && !dead) return false;
  const wait = last.status === 'failed' || dead ? PORTAL_REFRESH_RETRY_MS : PORTAL_REFRESH_EVERY_MS;
  return now - last.createdAt >= wait;
}

export function inFlightPortalRefresh(now: number, rows: readonly PortalRefreshRow[]): boolean {
  return rows.some(r => r.status === 'pending' || (r.status === 'running' && now - r.updatedAt < PORTAL_RUNNING_STALE_MS));
}

/** Whole days since `updated` (never negative); null when the date is missing or junk. */
export function rateAgeDays(updated: string | number | Date | null | undefined, now: number): number | null {
  if (updated == null) return null;
  const t = updated instanceof Date ? updated.getTime() : typeof updated === 'number' ? updated : Date.parse(updated);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : null;
}

export const isRateStale = (ageDays: number | null) => ageDays !== null && ageDays > PORTAL_STALE_DAYS;

export function ageLabel(ageDays: number | null): string {
  return ageDays === null ? 'unknown' : ageDays === 0 ? 'today' : ageDays === 1 ? '1 day ago' : `${ageDays} days ago`;
}
