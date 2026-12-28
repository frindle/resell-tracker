// Net worth by day, computed on read from the stored balances carried forward (no snapshot table).
import { addDays } from '../books/dates.ts';
import { la } from '../laDay.ts';
import { buildSchedule, fundedOn, type LoanLite } from '../loans.ts';
import type { NetWorthPayload, NwPoint } from './types.ts';

export type NwAccount = { id: number; name: string; kind: string; hidden: boolean; closedOn: string | null; creditCardId: number | null };
export type NwBalance = { accountId: number; date: string; source: string; balanceCents: number };
// LoanLite plus the fields the payload and the card-link rule need (a stored Loan row has them all).
export type NwLoan = LoanLite & { id: number; name: string; cardId: number | null };

const RANK: Record<string, number> = { manual: 0, simplefin: 1, ofx: 2 };

export function netWorth(i: { accounts: NwAccount[]; balances: NwBalance[]; loans: NwLoan[]; flips: Set<number>; today: string; maxDays?: number }): NetWorthPayload {
  // One balance per account and day: manual beats simplefin beats ofx.
  const series = new Map<number, { date: string; cents: number; rank: number }[]>();
  for (const b of [...i.balances].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0))) {
    const list = series.get(b.accountId) ?? [];
    const rank = RANK[b.source] ?? 3;
    const last = list[list.length - 1];
    if (last?.date === b.date) { if (rank < last.rank) list[list.length - 1] = { date: b.date, cents: b.balanceCents, rank }; } else list.push({ date: b.date, cents: b.balanceCents, rank });
    series.set(b.accountId, list);
  }
  // The raw balance (before any flip) of an account on a day; null before its first balance or after it closed.
  const rawOn = (a: NwAccount, day: string): number | null => {
    if (a.closedOn && day > a.closedOn) return null;
    let v: number | null = null;
    for (const p of series.get(a.id) ?? []) { if (p.date > day) break; v = p.cents; }
    return v;
  };
  const signed = (a: NwAccount, raw: number) => (i.flips.has(a.id) ? -raw : raw);

  const linked = new Set(i.accounts.map(a => a.creditCardId).filter((x): x is number => x != null));
  const loans = i.loans.filter(l => !(l.kind === 'card' && l.cardId != null && linked.has(l.cardId)))
    .map(l => ({
      l, funded: l.kind === 'installment' ? (fundedOn(l) ? la(fundedOn(l)!).day : null) : null,
      sched: l.kind === 'installment' ? buildSchedule(l).map(r => ({ day: la(r.date).day, bal: r.balanceCents })) : [],
      stmts: l.entries.filter(e => e.kind === 'statement' && e.balanceCents != null).map(e => ({ day: la(e.postedAt).day, bal: e.balanceCents as number })).sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    }));
  const owed = (x: (typeof loans)[number], day: string): number | null => {
    const last = <T extends { day: string }>(a: T[]) => a.filter(r => r.day <= day).pop();
    if (x.l.kind !== 'installment') return last(x.stmts)?.bal ?? null;
    if (x.funded && day < x.funded) return 0;
    return last(x.sched)?.bal ?? x.l.principalCents;
  };

  const at = (day: string) => {
    let assets = 0, debt = 0;
    for (const a of i.accounts) {
      const raw = rawOn(a, day);
      const v = raw == null ? 0 : signed(a, raw);
      if (v > 0) assets += v; else debt -= v;
    }
    for (const x of loans) debt += owed(x, day) ?? 0;
    return { assetsCents: assets, debtCents: debt, netCents: assets - debt };
  };

  const first = i.balances.reduce<string | null>((m, b) => (m == null || b.date < m ? b.date : m), null);
  const points: NwPoint[] = [];
  const oldest = addDays(i.today, 1 - (i.maxDays ?? 400));
  if (first) for (let d = first > oldest ? first : oldest; d <= i.today; d = addDays(d, 1)) points.push({ day: d, ...at(d) });

  const accounts: NetWorthPayload['accounts'] = [];
  const suspect: number[] = [];
  for (const a of i.accounts) {
    const raw = rawOn(a, i.today);
    if (raw == null && a.closedOn && i.today > a.closedOn) continue;
    const v = raw == null ? null : signed(a, raw);
    accounts.push({ id: a.id, name: a.name, kind: a.kind, hidden: a.hidden, balanceCents: v, asset: v != null && v > 0, flipped: i.flips.has(a.id) });
    if (a.kind === 'credit' && raw != null && raw > 0 && !i.flips.has(a.id)) suspect.push(a.id);
  }
  return { points, accounts, loans: loans.map(x => ({ id: x.l.id, name: x.l.name, balanceCents: owed(x, i.today) })), suspectSignAccountIds: suspect };
}
