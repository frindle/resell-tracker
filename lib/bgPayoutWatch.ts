// Read-only watcher for payment requests: what changed since the last run, plus alerts. Pure, unit tested.
// The state is kept in a Setting row (no schema change) and holds payment ids and statuses only.

import { payTime, num } from './bgPayout.ts';

export const STALE_DAYS = 14;
const VOID_ALERT_DAYS = 14;
const KEEP_EVENTS_MS = 48 * 3600 * 1000;
export const EVENT_WINDOW_MS = 26 * 3600 * 1000;

export type WatchPayment = { payment_id?: unknown; key?: unknown; status?: unknown; created_dt?: unknown };
export type WatchEvent = { at: number; kind: 'requested' | 'changed' | 'voided' };
export type WatchState = {
  statuses: Record<string, string>;
  events: WatchEvent[];
  alerts: { voided: number; stale: number; open: number; overCap: boolean };
  /** When the shadow mode last found a request it would make. */
  shadowAt?: number;
};

const idOf = (p: WatchPayment) => String(p.payment_id ?? p.key ?? '');
const statusOf = (p: WatchPayment) => String(p.status ?? '').trim().toUpperCase();
const isVoid = (s: string) => s.includes('VOID');

export function emptyWatch(): WatchState {
  return { statuses: {}, events: [], alerts: { voided: 0, stale: 0, open: 0, overCap: false } };
}

export function parseWatchState(json: string | null | undefined): WatchState | null {
  if (!json) return null;
  try {
    const s = JSON.parse(json) as WatchState;
    return s && typeof s.statuses === 'object' && Array.isArray(s.events) && s.alerts ? s : null;
  } catch { return null; }
}

export function advanceWatch(prev: WatchState | null, payments: WatchPayment[], now: number, flags: { overCap: boolean; shadowWould?: boolean; balance?: unknown }): WatchState {
  // Voids are manual: one only alerts while BG still owes a balance (remaining_balance above 0; unknown counts as none).
  const owed = (num(flags.balance) ?? 0) > 0;
  const statuses: Record<string, string> = {};
  const events = (prev?.events ?? []).filter(e => e.at > now - KEEP_EVENTS_MS);
  let voided = 0, stale = 0, open = 0;
  for (const p of payments) {
    const id = idOf(p), st = statusOf(p);
    if (!id) continue;
    statuses[id] = st;
    // The first ever run only records what exists; it reports nothing as new.
    if (prev) {
      const was = prev.statuses[id];
      if (was === undefined) events.push({ at: now, kind: 'requested' });
      else if (was !== st) events.push({ at: now, kind: isVoid(st) ? 'voided' : 'changed' });
    }
    const created = payTime(p.created_dt);
    if (st === 'REQUESTED') {
      open++;
      if (created != null && created < now - STALE_DAYS * 86400000) stale++;
    }
    if (owed && isVoid(st) && created != null && created > now - VOID_ALERT_DAYS * 86400000) voided++;
  }
  return {
    statuses, events,
    alerts: { voided, stale, open, overCap: flags.overCap },
    ...(flags.shadowWould ? { shadowAt: now } : prev?.shadowAt ? { shadowAt: prev.shadowAt } : {}),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Digest parts: counts only (the queue refuses amounts). `lines` are the alerts, each starting "ALERT " (a person should
 * look); `notes` are routine fragments for the digest to join into its routine line. alert is true when there is an alert.
 */
export function watchLines(s: WatchState | null, now: number): { lines: string[]; notes: string[]; alert: boolean } {
  if (!s) return { lines: [], notes: [], alert: false };
  const lines: string[] = [];
  const notes: string[] = [];
  const recent = s.events.filter(e => e.at > now - EVENT_WINDOW_MS);
  const n = (k: WatchEvent['kind']) => recent.filter(e => e.kind === k).length;
  const made = n('requested'), changed = n('changed');
  if (made > 0) notes.push(`${plural(made, 'BG payout request')} made`);
  if (changed > 0) notes.push(`${plural(changed, 'BG payout request')} changed status`);
  if (s.alerts.open > 0) notes.push(`${plural(s.alerts.open, 'BG payout request')} open`);
  if (s.alerts.voided > 0) lines.push(`ALERT BG payout: ${plural(s.alerts.voided, 'request')} voided.`);
  if (s.alerts.stale > 0) lines.push(`ALERT BG payout: ${plural(s.alerts.stale, 'request')} still REQUESTED after ${STALE_DAYS} days.`);
  if (s.alerts.overCap) lines.push('ALERT BG payout: balance is over the auto-request cap, request it by hand.');
  if (s.shadowAt && s.shadowAt > now - EVENT_WINDOW_MS) notes.push('a BG payout request would have been made (shadow)');
  return { lines, notes, alert: lines.length > 0 };
}
