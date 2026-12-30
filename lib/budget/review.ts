// The review queue: stores with uncategorised rows, biggest first, with one-tap suggestions.
import { isBroadKey } from './storeKey.ts';
import { unassigned } from './assign.ts';
import { loadSlices } from './load.ts';
import { transferHints } from './transferHints.ts';
import type { CatKind, ReviewGroup, ReviewPayload, Slice } from './types.ts';

const TRANSFER_WORDS = /transfer|xfer|payment|autopay|zelle|venmo|cash app/;

function tally(ids: (number | null)[]): [number, number][] {
  const m = new Map<number, number>();
  for (const id of ids) if (id != null) m.set(id, (m.get(id) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
}

export async function loadReview(userId: number, limit = 100): Promise<ReviewPayload> {
  const { rows, slices, categories, meta } = await loadSlices(userId);
  const paid = new Map(rows.map(r => [r.txnId, -r.amountCents]));
  const cat = new Map(categories.map(c => [c.id, c]));
  const usable = (id: number) => { const c = cat.get(id); return c != null && !c.archived; };
  const all = slices.filter(s => s.categoryId == null);
  const byKey = new Map<string, Slice[]>();
  // Rows with part of a split already assigned are not grouped: a store-wide assignment would wipe their parts.
  for (const s of unassigned(slices)) byKey.set(s.key, [...(byKey.get(s.key) ?? []), s]);
  const assignedByKey = new Map<string, number[]>();
  for (const s of slices) if (s.categoryId != null) assignedByKey.set(s.key, [...(assignedByKey.get(s.key) ?? []), s.categoryId]);
  const overall = tally(slices.map(s => s.categoryId)).map(([id]) => id).filter(usable);

  const groups: ReviewGroup[] = [...byKey].map(([key, list]) => {
    const outCents = list.reduce((t, s) => t + (s.cents < 0 ? -s.cents : 0), 0);
    const inCents = list.reduce((t, s) => t + (s.cents > 0 ? s.cents : 0), 0);
    const dates = list.map(s => s.date).sort();
    const mine = tally(assignedByKey.get(key) ?? []).filter(([id]) => usable(id));
    const total = (assignedByKey.get(key) ?? []).length;
    const suggest = mine.length ? { categoryId: mine[0][0], share: mine[0][1] / total } : null;
    const rank = (k: CatKind) => (outCents === 0 ? (k === 'spending' ? 1 : 0) : 0);
    const fitting = overall.filter(id => (outCents === 0 || cat.get(id)!.kind !== 'income') && (cat.get(id)!.kind !== 'excluded' || TRANSFER_WORDS.test(key))).sort((a, b) => rank(cat.get(a)!.kind) - rank(cat.get(b)!.kind));
    const chips = [...new Set([...(suggest ? [suggest.categoryId] : []), ...fitting])].slice(0, 5);
    return {
      key, sample: list.reduce((a, b) => (Math.abs(b.cents) > Math.abs(a.cents) ? b : a)).desc, count: list.length, outCents, inCents,
      firstDate: dates[0], lastDate: dates[dates.length - 1], txnIds: list.slice(0, 200).map(s => s.txnId), suggest, chips,
      looksLikeTransfer: TRANSFER_WORDS.test(key), broad: isBroadKey(key),
      accounts: [...new Set(list.map(s => meta.accountNames[s.accountId]).filter(Boolean))],
      paidCents: list.reduce((t, s) => t + (s.cents < 0 ? paid.get(s.txnId) ?? 0 : 0), 0),
    };
  }).sort((a, b) => b.outCents + b.inCents - (a.outCents + a.inCents) || (a.key < b.key ? -1 : 1));

  return {
    groups: groups.slice(0, limit), totalGroups: groups.length,
    uncategorisedOutCents: all.reduce((t, s) => t + (s.cents < 0 ? -s.cents : 0), 0),
    uncategorisedInCents: all.reduce((t, s) => t + (s.cents > 0 ? s.cents : 0), 0),
    hintTxnIds: [...transferHints(all.map(s => ({ txnId: s.txnId, accountId: s.accountId, date: s.date, cents: s.cents })))],
  };
}
