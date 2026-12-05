// Dismissing a cross-group flag. Pure (type-only import), unit tested.
//
// A dismissal is per user and per (this deal, other group's deal) pair, and
// remembers the gap it was dismissed at. The flag stays hidden until the gap
// grows by more than the threshold beyond that, then it shows again.
import { flagKey, type CrossGroupFlag, type GroupId } from './crossGroup.ts';

export const DISMISS_SETTING_KEY = 'cross_group_dismissed';
const MAX_DISMISSALS = 500;

export type Dismissals = Record<string, number>;

export const pairKey = (group: GroupId, id: string, f: Pick<CrossGroupFlag, 'group' | 'id'>) =>
  `${flagKey(group, id)}>${flagKey(f.group, f.id)}`;

export function parseDismissals(raw: string | null | undefined): Dismissals {
  try {
    const v = JSON.parse(raw ?? '');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Dismissals = {};
    for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
    return out;
  } catch { return {}; }
}

/** Hidden while the gap is no more than `threshold` above what it was when dismissed. */
export function isDismissed(pair: string, diff: number, d: Dismissals, threshold: number): boolean {
  const at = d[pair];
  return at !== undefined && !(diff > at + threshold);
}

export function annotateDismissed(flags: Record<string, CrossGroupFlag>, d: Dismissals, threshold: number): Record<string, CrossGroupFlag> {
  const out: Record<string, CrossGroupFlag> = {};
  for (const [key, f] of Object.entries(flags)) {
    const pair = `${key}>${flagKey(f.group, f.id)}`;
    out[key] = { ...f, pair, dismissed: isDismissed(pair, f.diff, d, threshold) };
  }
  return out;
}

/** Adds (or re-dismisses at the current gap); the oldest entries go first past the cap. */
export function withDismissal(d: Dismissals, pair: string, diff: number): Dismissals {
  const next: Dismissals = { ...d };
  delete next[pair]; // re-insert last so it counts as newest
  next[pair] = diff;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_DISMISSALS))) delete next[k];
  return next;
}

export function withoutDismissal(d: Dismissals, pair: string): Dismissals {
  const next = { ...d };
  delete next[pair];
  return next;
}
