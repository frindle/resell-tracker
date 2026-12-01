// Business costs entered by hand. Posts Dr expense (business share) / Dr Owner
// draws (personal share) / Cr the account it was paid from. Voiding reverses it.
import type { DesiredEntry } from './desired.ts';
import type { Business, LineInput } from './types.ts';
import type { BooksStore } from './types.ts';
import { accountForCategory } from './chart.ts';
import { applyDesired, type ReconcileResult } from './reconcile.ts';

export type CostForBooks = {
  id: number;
  business: string; // resell | darkbloom | shared
  date: string;
  amountCents: number;
  category: string;
  vendor: string | null;
  purpose: string | null;
  businessPct: number; // 0..100
  paidFromAccountId: number;
  voidedAt: Date | null;
};

export function desiredCostEntry(c: CostForBooks): DesiredEntry[] {
  if (c.voidedAt) return [];
  const pct = Math.min(100, Math.max(0, Math.round(c.businessPct)));
  const bizPart = Math.round((c.amountCents * pct) / 100);
  const personal = c.amountCents - bizPart;
  const biz = (c.business === 'resell' || c.business === 'darkbloom' ? c.business : 'shared') as Business;
  const lines: LineInput[] = [];
  if (bizPart) lines.push({ account: accountForCategory(c.category), amountCents: bizPart, business: biz, memo: c.purpose });
  if (personal) lines.push({ account: 'owner_draws', amountCents: personal, business: 'shared', memo: `Personal share (${100 - pct}%)` });
  lines.push({ account: c.paidFromAccountId, amountCents: -c.amountCents, business: 'shared' });
  const who = c.vendor ? ` - ${c.vendor}` : '';
  return [{ sourceKey: `cost:${c.id}`, date: c.date, memo: `Cost: ${c.category}${who} (${pct}% business)`, source: 'cost', lines }];
}

/**
 * Costs dated before go-live are not posted: the user-typed opening balances (bank, card, loans) are as of the day
 * before go-live and already include that spending, so a posting would count it twice. Orders follow the same rule.
 * A pre-go-live cost that already has a live entry keeps it (untouched, so posted totals do not move); void the cost
 * to remove it.
 */
export async function reconcileCosts(store: BooksStore, userId: number, costs: CostForBooks[], now: Date, goLive: string): Promise<ReconcileResult> {
  const posted = new Set((await store.livePosted(userId, 'cost:')).map(e => e.sourceKey));
  const wanted = costs.filter(c => c.date >= goLive || posted.has(`cost:${c.id}`));
  return applyDesired(store, userId, wanted.flatMap(desiredCostEntry), { prefix: 'cost:' }, now);
}
