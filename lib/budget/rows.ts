// Pure: which bank rows count in the budget and how a row's counted amount is cut into categories.
import type { AssignIn, BudgetRow, CatKind, Mode, Slice } from './types.ts';
import { storeKey } from './storeKey.ts';

export type TxnIn = { id: number; bankAccountId: number; postedDate: string; amountCents: number; description: string; pending: boolean; matchStatus: string };
export type EditIn = { name: string | null; note: string | null; date: string | null; half: boolean | null; sharedCents: number | null; coveredCents: number | null; reviewed: boolean; hidden: boolean };

export function budgetRows(txns: TxnIn[], personalLinks: { txnId: number; amountCents: number }[], mode: Mode, edits: ReadonlyMap<number, EditIn> = new Map(), halfStores: ReadonlySet<string> = new Set(), booksCats: ReadonlyMap<number, number> = new Map()): BudgetRow[] {
  const personal = new Map<number, number>();
  for (const l of personalLinks) personal.set(l.txnId, (personal.get(l.txnId) ?? 0) + l.amountCents);
  const out: BudgetRow[] = [];
  for (const t of txns) {
    if (t.pending || t.matchStatus === 'ignored') continue;
    let counted: number;
    if (mode === 'links') {
      const sum = Math.min(personal.get(t.id) ?? 0, Math.abs(t.amountCents));
      if (sum <= 0) continue;
      counted = Math.sign(t.amountCents) * sum;
    } else {
      if (t.amountCents === 0) continue;
      counted = t.amountCents;
    }
    const e = edits.get(t.id), desc = e?.name ?? t.description, key = storeKey(desc), booksCat = booksCats.get(t.id) ?? null, half = booksCat == null && (e?.half ?? halfStores.has(key));
    // Half of what is left of the shared part is theirs. An odd cent stays with the user.
    const abs = Math.abs(counted), theirs = half ? Math.max(0, Math.floor((Math.min(e?.sharedCents ?? abs, abs) - (e?.coveredCents ?? 0)) / 2)) : 0;
    out.push({
      txnId: t.id, accountId: t.bankAccountId, date: e?.date ?? t.postedDate, bankDate: t.postedDate, desc, bankDesc: t.description, key, amountCents: t.amountCents,
      countedCents: Math.sign(counted) * (abs - theirs), half, sharedCents: half ? e?.sharedCents ?? null : null, coveredCents: half ? e?.coveredCents ?? null : null, note: e?.note ?? null, reviewed: booksCat != null || (e?.reviewed ?? false), hidden: e?.hidden ?? false, booksCat,
    });
  }
  return out;
}

/** Cut a counted amount over a row's assignments. Explicit parts first (ascending id, clipped), the null part takes the rest, a leftover is uncategorised. The cents always sum to countedCents. */
export function splitAssign(countedCents: number, parts: { id: number; categoryId: number; amountCents: number | null; hidden?: boolean; date?: string | null }[]): { categoryId: number | null; cents: number; hidden?: boolean; date?: string }[] {
  if (!parts.length) return [{ categoryId: null, cents: countedCents }];
  const sign = Math.sign(countedCents);
  let remaining = Math.abs(countedCents);
  const out: { categoryId: number | null; cents: number; hidden?: boolean; date?: string }[] = [];
  const extra = (p: { hidden?: boolean; date?: string | null } | undefined) => ({ ...(p?.hidden ? { hidden: true } : {}), ...(p?.date ? { date: p.date } : {}) });
  const sorted = [...parts].sort((a, b) => a.id - b.id);
  for (const p of sorted) {
    if (p.amountCents == null) continue;
    const take = Math.min(p.amountCents, remaining);
    remaining -= take;
    if (take > 0) out.push({ categoryId: p.categoryId, cents: sign * take, ...extra(p) });
  }
  const rest = sorted.find(p => p.amountCents == null);
  if (remaining > 0) out.push({ categoryId: rest ? rest.categoryId : null, cents: sign * remaining, ...extra(rest) });
  return out;
}

export function sliceRows(rows: BudgetRow[], assigns: AssignIn[]): Slice[] {
  const byTxn = new Map<number, AssignIn[]>();
  for (const a of assigns) byTxn.set(a.txnId, [...(byTxn.get(a.txnId) ?? []), a]);
  const out: Slice[] = [];
  for (const r of rows) {
    const mine = byTxn.get(r.txnId) ?? [];
    const src = new Map(mine.map(a => [a.categoryId, a.source]));
    for (const s of splitAssign(r.countedCents, mine)) {
      out.push({ txnId: r.txnId, accountId: r.accountId, date: s.date ?? r.date, key: r.key, desc: r.desc, categoryId: s.categoryId, cents: s.cents, source: s.categoryId == null ? null : src.get(s.categoryId) ?? null, ...(s.hidden ? { hidden: true } : {}) });
    }
  }
  return out;
}

export const fits = (kind: CatKind, cents: number): boolean => kind !== 'income' || cents > 0;
