// Reads the bank rows that count in the budget and cuts them into category slices. Reads only; never takes the books lock.
import { prisma } from '../db';
import { monthOf } from '../books/dates.ts';
import { booksEnabled } from '../books/service.ts';
import { budgetRows, sliceRows } from './rows.ts';
import { getPrefs } from './prefs.ts';
import type { AssignIn, BudgetRow, CatKind, CategoryRow, LimitRow, LoadMeta, Slice, Source } from './types.ts';

const CHUNK = 500;
// What Books marks as Darkbloom is listed in the budget under the not-counted category of this name, when there is one.
// shortcut: a charge that is part personal shows only its personal part, upgrade if Darkbloom purchases get split.
const FROM_BOOKS: Record<string, string> = { darkbloom_cost: 'ai purchases', darkbloom_cost_refund: 'ai purchases', darkbloom: 'ai payments' };
// The rest Books can place, for the lists (`business`): every bank row then shows somewhere. Duplicates stay out.
const BUSINESS: Record<string, string> = {
  order_charge: 'reselling purchase', order_refund: 'reselling purchase', order_cancel_refund: 'reselling purchase',
  payout: 'reselling payment', payout_bonus: 'reselling payment', payout_shortfall: 'reselling payment', cashback: 'reselling payment',
  darkbloom_topup: 'ai purchases', transfer: 'transfers', reversal_pair: 'transfers', card_payment: 'card payments',
  cost: 'business', utility: 'business', interest: 'business', cash_back: 'business', commission: 'business',
};

const hasName = (c: { name: string; aliases: string[] }, name: string) => c.name.toLowerCase() === name || c.aliases.includes(name);
/** Transfers and card payments: to Books both are money moving between your own accounts, so which of the two a charge shows as is the budget's to say. */
export const isMove = (c: { kind: string; name: string; aliases: string[] }) => c.kind === 'excluded' && (hasName(c, 'transfers') || hasName(c, 'card payments'));
export const isSelling = (c: { kind: string; name: string; aliases: string[] }) => c.kind === 'excluded' && (hasName(c, 'reselling purchase') || hasName(c, 'reselling payment'));

/** The not-counted category a Books mark is listed under, if the user has one. */
export async function categoryOfBooks(userId: number, kind: 'darkbloom' | 'darkbloom_cost'): Promise<number | null> {
  const cats = await prisma.budgetCategory.findMany({ where: { userId, kind: 'excluded', archivedAt: null }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
  return cats.find(c => hasName({ name: c.name, aliases: parseAliases(c.aliases) }, FROM_BOOKS[kind]))?.id ?? null;
}

export async function inChunks<T, R>(ids: T[], fn: (part: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await fn(ids.slice(i, i + CHUNK))));
  return out;
}

/** Charges before the budget's start date are left out, except with `history`: finding monthly bills needs the older ones. Charges and parts the user hid, and parts on a day out of range, are left out, except with `hidden`. Charges Books has not placed count nowhere; `open` lists them, flagged. `business` lists what Books matched to orders, payouts and transfers, under the not-counted category for it. */
export async function loadSlices(userId: number, opts: { from?: string; to?: string; history?: boolean; hidden?: boolean; open?: boolean; business?: boolean } = {}): Promise<{ rows: BudgetRow[]; slices: Slice[]; categories: CategoryRow[]; limits: LimitRow[]; meta: LoadMeta }> {
  const mode = (await booksEnabled(userId)) ? 'links' : 'all';
  const prefs = await getPrefs(userId);
  const accounts = (await prisma.bankAccount.findMany({ where: { userId, hidden: false }, select: { id: true, name: true, kind: true } }))
    .filter(a => !prefs.skipAccounts.includes(a.id) && (mode === 'links' || a.kind !== 'investment'));
  const accountIds = accounts.map(a => a.id);
  const onAccounts = { userId, bankAccountId: { in: accountIds }, matchStatus: { not: 'ignored' } };

  const start = opts.history ? null : prefs.start;
  const from = [opts.from, start].filter(d => d != null).sort().pop();
  const edits = new Map((await prisma.budgetEdit.findMany({ where: { userId } })).map(e => [e.txnId, e]));
  // A charge or a part of it that the user moved to another day is read whatever the bank's date is, then held to the range by its new day.
  const partDays = await prisma.budgetTxn.findMany({ where: { userId, date: { not: null } }, select: { txnId: true } });
  const moved = [...[...edits.values()].filter(e => e.date), ...partDays].map(e => e.txnId);
  const range = { ...(from ? { gte: from } : {}), ...(opts.to ? { lte: opts.to } : {}) };
  const txns = await prisma.bankTransaction.findMany({
    where: { ...onAccounts, pending: false, ...(from || opts.to ? { OR: [{ postedDate: range }, { id: { in: moved } }] } : {}) },
    select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, description: true, pending: true, matchStatus: true, suggestion: true },
  });
  const marks = opts.business ? { ...FROM_BOOKS, ...BUSINESS } : FROM_BOOKS;
  const links = mode === 'links'
    ? await inChunks(txns.map(t => t.id), part => prisma.bankMatch.findMany({ where: { userId, kind: { in: ['personal', ...Object.keys(marks)] }, txnId: { in: part } }, select: { txnId: true, amountCents: true, kind: true, refId: true } }))
    : [];
  const categories: CategoryRow[] = (await prisma.budgetCategory.findMany({ where: { userId }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] })).map(c => ({
    id: c.id, groupName: c.groupName, name: c.name, kind: c.kind as CatKind, sort: c.sort, rolloverFrom: start && c.rolloverFrom && c.rolloverFrom < monthOf(start) ? monthOf(start) : c.rolloverFrom, archived: c.archivedAt != null, aliases: parseAliases(c.aliases),
  }));
  const named = (name: string | undefined) => categories.find(c => name && c.kind === 'excluded' && !c.archived && hasName(c, name))?.id;
  // A personal charge whose order was later marked as a Darkbloom purchase is one too.
  const orderIds = [...new Set(links.filter(l => l.kind === 'personal' && l.refId > 0).map(l => l.refId))];
  const darkbloom = new Set((await inChunks(orderIds, ids => prisma.order.findMany({ where: { userId, id: { in: ids }, darkbloomCategory: { not: null } }, select: { id: true } }))).map(o => o.id));
  const personal = links.filter(l => l.kind === 'personal' && !darkbloom.has(l.refId)), own = new Set(personal.map(l => l.txnId));
  // A transfer that lands on a credit card is a card payment, on both of its rows.
  const moves = links.filter(l => l.kind === 'transfer');
  const onCard = new Set((await inChunks([...new Set(moves.flatMap(l => [l.txnId, l.refId]))], ids => prisma.bankTransaction.findMany({ where: { userId, id: { in: ids }, amountCents: { gt: 0 }, account: { kind: 'credit' } }, select: { id: true } }))).map(t => t.id));
  const markOf = (l: (typeof links)[number]) => (l.kind === 'personal' ? 'darkbloom_cost' : l.kind === 'transfer' && (onCard.has(l.txnId) || onCard.has(l.refId)) ? 'card_payment' : l.kind);
  const booksCats = new Map(links.filter(l => !own.has(l.txnId)).flatMap(l => { const id = named(marks[markOf(l)]) ?? named(marks[l.kind]); return id == null ? [] : [[l.txnId, id] as const]; }));
  const open = new Set(mode === 'links' && opts.open ? txns.filter(t => t.matchStatus === 'unmatched' || t.matchStatus === 'suggested').map(t => t.id) : []);
  const suggestedBy = new Map(txns.filter(t => open.has(t.id)).map(t => [t.id, parseSuggestion(t.suggestion)]));
  const unplaced = txns.filter(t => open.has(t.id)).map(t => ({ txnId: t.id, amountCents: Math.abs(t.amountCents) }));
  const found = budgetRows(txns, [...personal, ...links.filter(l => booksCats.has(l.txnId)), ...unplaced], mode, edits, new Set(prefs.halfStores), booksCats)
    .filter(r => opts.hidden || !r.hidden)
    .map(r => (open.has(r.txnId) ? { ...r, open: true, suggested: suggestedBy.get(r.txnId) } : r));

  const assignRows = await inChunks(found.map(r => r.txnId), part => prisma.budgetTxn.findMany({ where: { userId, txnId: { in: part } }, orderBy: { id: 'asc' } }));
  const moveCats = new Set(categories.filter(isMove).map(c => c.id));
  const relabelled = new Set(assignRows.filter(a => a.source === 'user' && moveCats.has(booksCats.get(a.txnId)!) && moveCats.has(a.categoryId)).map(a => a.txnId));
  for (const a of assignRows) if (!moveCats.has(a.categoryId)) relabelled.delete(a.txnId); // an older split with real spending in it
  const assigns: AssignIn[] = assignRows.filter(a => !booksCats.has(a.txnId) || relabelled.has(a.txnId)).map(a => ({ id: a.id, txnId: a.txnId, categoryId: a.categoryId, amountCents: a.amountCents, source: a.source as Source, hidden: a.hidden, date: a.date }));
  for (const r of found) if (r.booksCat != null && !relabelled.has(r.txnId)) assigns.push({ id: 0, txnId: r.txnId, categoryId: r.booksCat, amountCents: null, source: 'rule' });
  const inRange = (s: Slice) => (!from || s.date >= from) && (!opts.to || s.date <= opts.to);
  const cut = sliceRows(found, assigns), here = new Set(cut.filter(inRange).map(s => s.txnId));
  const rows = found.filter(r => here.has(r.txnId)), slices = cut.filter(s => here.has(s.txnId) && (opts.hidden || (!s.hidden && inRange(s))));

  const limits: LimitRow[] = (await prisma.budgetLimit.findMany({ where: { userId } })).map(l => ({ categoryId: l.categoryId, month: l.month, limitCents: l.limitCents }));

  const pending = await prisma.bankTransaction.aggregate({ where: { ...onAccounts, pending: true }, _count: { _all: true }, _sum: { amountCents: true } });
  const waiting = mode === 'links'
    ? (await prisma.bankTransaction.findMany({ where: { ...onAccounts, pending: false, matchStatus: { in: ['unmatched', 'suggested'] }, ...(start ? { postedDate: { gte: start } } : {}) }, select: { id: true } })).map(t => t.id)
    : null;
  const labelled = new Set((await inChunks(waiting ?? [], part => prisma.budgetTxn.findMany({ where: { userId, txnId: { in: part } }, select: { txnId: true } }))).map(a => a.txnId));
  const unreviewedCount = waiting && waiting.filter(id => !labelled.has(id)).length;
  const firstDate = slices.filter(inRange).reduce<string | null>((m, s) => (m == null || s.date < m ? s.date : m), null);

  return {
    rows, slices, categories, limits,
    meta: { mode, pendingCount: pending._count._all, pendingCents: pending._sum.amountCents ?? 0, unreviewedCount, firstDate, accountNames: Object.fromEntries(accounts.map(a => [a.id, a.name])) },
  };
}

function parseSuggestion(raw: string | null): BudgetRow['suggested'] {
  try { const v = JSON.parse(raw ?? 'null'); return typeof v?.kind === 'string' ? v : null; } catch { return null; }
}

export function parseAliases(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}
