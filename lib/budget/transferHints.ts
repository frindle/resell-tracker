// Pure: pairs of rows that look like one move of money between two accounts.
import { diffDays } from './dates.ts';

type Item = { txnId: number; accountId: number; date: string; cents: number };

/** Greedy one-to-one pairing, nearest date first, ties by the lower txnId. */
export function transferPairs(items: Item[], maxDays = 5): [number, number][] {
  const out = items.filter(i => i.cents < 0);
  const inn = items.filter(i => i.cents > 0);
  const cand: { days: number; lo: number; hi: number }[] = [];
  for (const a of out) for (const b of inn) {
    if (a.accountId === b.accountId || a.cents !== -b.cents) continue;
    const days = Math.abs(diffDays(a.date, b.date));
    if (days <= maxDays) cand.push({ days, lo: Math.min(a.txnId, b.txnId), hi: Math.max(a.txnId, b.txnId) });
  }
  cand.sort((x, y) => x.days - y.days || x.lo - y.lo || x.hi - y.hi);
  const used = new Set<number>();
  const pairs: [number, number][] = [];
  for (const c of cand) {
    if (used.has(c.lo) || used.has(c.hi)) continue;
    used.add(c.lo); used.add(c.hi);
    pairs.push([c.lo, c.hi]);
  }
  return pairs;
}

/** Both ids of every pair. */
export const transferHints = (items: Item[], maxDays = 5): Set<number> => new Set(transferPairs(items, maxDays).flat());
