// Put counted bank rows into categories, with undo. Labels only: toBooks.ts carries the choice into Books.
import { prisma } from '../db';
import { BudgetError } from './api.ts';
import { isMove, loadSlices } from './load.ts';
import { checkParts } from './parts.ts';
import { getPrefs, setPrefs } from './prefs.ts';
import { isRealDay } from '../books/commission.ts';
import { fits } from './rows.ts';
import { idList, str } from './validate.ts';
import type { AssignResult, CatKind, Slice, Source, UndoToken } from './types.ts';

const SOURCES: Source[] = ['user', 'rule', 'origin', 'auto'];
const CHUNK = 500;
type Part = { categoryId: number; amountCents: number | null; hidden?: boolean; date?: string | null };
const dayOrNull = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v !== 'string' || !isRealDay(v)) throw new BudgetError(400, 'date is not valid');
  return v;
};

const chunks = <T>(a: T[]): T[][] => Array.from({ length: Math.ceil(a.length / CHUNK) }, (_, i) => a.slice(i * CHUNK, (i + 1) * CHUNK));
const posInt = (v: unknown, field: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new BudgetError(400, `${field} must be an id`);
  return v;
};

/** Slices of rows that hold no assignment at all. A row with a partly assigned split is left alone, so no one's parts are wiped. */
export function unassigned(slices: Slice[]): Slice[] {
  const touched = new Set(slices.filter(s => s.categoryId != null).map(s => s.txnId));
  return slices.filter(s => s.categoryId == null && !touched.has(s.txnId));
}

async function ownCategories(userId: number, ids: number[]) {
  const found = await prisma.budgetCategory.findMany({ where: { userId, id: { in: ids } } });
  if (found.length !== new Set(ids).size) throw new BudgetError(404, 'category not found');
  return new Map(found.map(c => [c.id, c]));
}

export async function assignTxns(userId: number, i: { txnIds?: number[]; key?: string; categoryId: number | null; parts?: Part[]; always?: boolean }): Promise<AssignResult> {
  const txnIds = [...new Set(i.txnIds === undefined ? [] : idList(i.txnIds, 5000, 'txnIds'))];
  const key = i.key === undefined ? undefined : str(i.key, 200, 'key');
  if (!txnIds.length && key === undefined) throw new BudgetError(400, 'nothing to assign');
  if (i.categoryId === undefined) throw new BudgetError(400, 'categoryId is required');
  const categoryId = i.categoryId === null ? null : posInt(i.categoryId, 'categoryId');
  const always = i.always === true;
  if (i.parts !== undefined && (categoryId !== null || always)) throw new BudgetError(400, 'a split takes parts, not a category');
  if (always && (categoryId === null || key === undefined)) throw new BudgetError(400, 'always needs a category and a store');
  if (i.parts !== undefined && !Array.isArray(i.parts)) throw new BudgetError(400, 'parts must be a list');
  const parts = i.parts === undefined ? null : i.parts.map(p => ({ categoryId: posInt(p?.categoryId, 'part category'), amountCents: p.amountCents ?? null, hidden: p.hidden === true, date: dayOrNull(p.date) }));
  if (parts && (txnIds.length !== 1 || key !== undefined)) throw new BudgetError(400, 'a split needs exactly one charge');
  const single = txnIds.length === 1 && key === undefined;

  const cats = await ownCategories(userId, parts ? parts.map(p => p.categoryId) : categoryId == null ? [] : [categoryId]);
  for (const c of cats.values()) if (c.archivedAt) throw new BudgetError(409, 'category is archived');

  const { rows, slices, categories } = await loadSlices(userId, { hidden: true, open: true, business: true });
  const unplaced = new Set(rows.filter(r => r.open).map(r => r.txnId));
  // A transfer Books matched can still be relabelled as a card payment, or back: that changes nothing in Books.
  const moves = new Set(categories.filter(isMove).map(c => c.id)), relabel = !parts && (categoryId == null || moves.has(categoryId));
  const inBooks = new Set(rows.filter(r => r.booksCat != null && !(relabel && moves.has(r.booksCat))).map(r => r.txnId));
  if (single && inBooks.has(txnIds[0])) throw new BudgetError(400, 'Books has more than a category for this charge, like a payout or a receipt. Change it there.');
  const counted = new Map(rows.map(r => [r.txnId, r.countedCents]));
  for (const id of txnIds) if (!counted.has(id)) throw new BudgetError(404, 'not found');
  if (parts) {
    const err = checkParts(Math.abs(counted.get(txnIds[0])!), parts);
    if (err) throw new BudgetError(400, err);
    const own = rows.find(r => r.txnId === txnIds[0])!.date, { start } = await getPrefs(userId);
    for (const p of parts) if (p.date === own) p.date = null; // follows the charge when its day is changed
    if (start && parts.every(p => (p.date ?? own) < start)) throw new BudgetError(400, `your budget starts on ${start}, so one part has to count on or after that day`);
  }
  const fresh = new Set(unassigned(slices).filter(s => s.key === key && !unplaced.has(s.txnId)).map(s => s.txnId));
  const bulk = [...fresh].filter(id => !txnIds.includes(id));
  const targets = [...txnIds, ...bulk];

  const fit = (id: number) => {
    const cents = counted.get(id)!;
    return (parts ? [...cats.values()] : categoryId == null ? [] : [cats.get(categoryId)!]).every(c => fits(c.kind as CatKind, cents));
  };
  const ok = targets.filter(id => !inBooks.has(id) && fit(id));
  const fromBooks = targets.filter(id => inBooks.has(id)).length;
  if (txnIds.length && ok.length === 0) throw new BudgetError(400, fromBooks ? 'Books already sorts these charges. Change them there.' : 'income categories need money in');

  const before = new Map<number, UndoToken['entries'][number]['parts']>(ok.map(id => [id, []]));
  for (const part of chunks(ok)) {
    for (const b of await prisma.budgetTxn.findMany({ where: { userId, txnId: { in: part } }, orderBy: { id: 'asc' } })) {
      before.get(b.txnId)!.push({ categoryId: b.categoryId, amountCents: b.amountCents, source: b.source as Source, hidden: b.hidden, date: b.date });
    }
  }
  const rule = always ? await prisma.budgetStoreRule.findFirst({ where: { userId, key } }) : null;
  const next: Part[] = parts ?? (categoryId == null ? [] : [{ categoryId, amountCents: null }]);

  await prisma.$transaction(async tx => {
    for (const part of chunks(ok)) {
      await tx.budgetTxn.deleteMany({ where: { userId, txnId: { in: part } } });
      await tx.budgetTxn.createMany({ data: part.flatMap(txnId => next.map(p => ({ userId, txnId, categoryId: p.categoryId, amountCents: p.amountCents, source: 'user', hidden: p.hidden, date: p.date }))) });
      // Sorting a charge by hand is looking at it; taking its category away asks for another look.
      const reviewed = next.length > 0, have = new Set((await tx.budgetEdit.findMany({ where: { txnId: { in: part } }, select: { txnId: true } })).map(e => e.txnId));
      await tx.budgetEdit.updateMany({ where: { txnId: { in: part } }, data: { reviewed } });
      if (reviewed) await tx.budgetEdit.createMany({ data: part.filter(id => !have.has(id)).map(txnId => ({ userId, txnId, reviewed })) });
    }
    if (always) await tx.budgetStoreRule.upsert({ where: { userId_key: { userId, key: key! } }, create: { userId, key: key!, categoryId: categoryId!, source: 'user' }, update: { categoryId: categoryId!, source: 'user' } });
  });

  return {
    open: ok.filter(id => unplaced.has(id)), changed: ok.length, skipped: targets.length - ok.length - fromBooks, fromBooks,
    rule: always ? { key: key!, categoryId: categoryId!, applied: bulk.filter(id => ok.includes(id)).length } : null,
    undo: {
      entries: ok.map(txnId => ({ txnId, parts: before.get(txnId)! })),
      rule: always ? { key: key!, before: rule ? { categoryId: rule.categoryId, source: rule.source as 'user' | 'origin' } : null } : null,
    },
  };
}

export async function undoAssign(userId: number, token: UndoToken): Promise<{ restored: number }> {
  const bad = () => new BudgetError(400, 'nothing to undo');
  if (!token || !Array.isArray(token.entries) || token.entries.length > 5000) throw bad();
  for (const e of token.entries) {
    posInt(e?.txnId, 'txnId');
    if (!Array.isArray(e.parts) || e.parts.length > 20) throw bad();
    for (const p of e.parts) if (!Number.isInteger(p?.categoryId) || !(p.amountCents === null || (Number.isInteger(p.amountCents) && p.amountCents > 0)) || !SOURCES.includes(p.source)) throw bad(); else dayOrNull(p.date);
  }
  const rule = token.rule;
  if (rule) { str(rule.key, 200, 'key'); if (rule.before && (!Number.isInteger(rule.before.categoryId) || !['user', 'origin'].includes(rule.before.source))) throw bad(); }

  const ids = token.entries.map(e => e.txnId);
  let owned = 0;
  for (const part of chunks(ids)) owned += await prisma.bankTransaction.count({ where: { userId, id: { in: part } } });
  if (owned !== new Set(ids).size || owned !== ids.length) throw new BudgetError(404, 'not found');
  const catIds = [...new Set([...token.entries.flatMap(e => e.parts.map(p => p.categoryId)), ...(rule?.before ? [rule.before.categoryId] : [])])];
  await ownCategories(userId, catIds);

  await prisma.$transaction(async tx => {
    for (const e of token.entries) {
      await tx.budgetTxn.deleteMany({ where: { userId, txnId: e.txnId } });
      if (!e.parts.length) await tx.budgetEdit.updateMany({ where: { userId, txnId: e.txnId }, data: { reviewed: false } });
      else await tx.budgetTxn.createMany({ data: e.parts.map(p => ({ userId, txnId: e.txnId, categoryId: p.categoryId, amountCents: p.amountCents, source: p.source, hidden: p.hidden === true, date: p.date ?? null })) });
    }
    if (rule) {
      if (rule.before) await tx.budgetStoreRule.upsert({ where: { userId_key: { userId, key: rule.key } }, create: { userId, key: rule.key, categoryId: rule.before.categoryId, source: rule.before.source }, update: { categoryId: rule.before.categoryId, source: rule.before.source } });
      else await tx.budgetStoreRule.deleteMany({ where: { userId, key: rule.key } });
    }
  });
  return { restored: token.entries.length };
}

/** Removes what the auto-sort put in and turns it off, so the next sync does not put it back. */
export async function undoAutoSort(userId: number): Promise<{ restored: number }> {
  if ((await getPrefs(userId)).autoSort) await setPrefs(userId, { autoSort: false });
  const { count } = await prisma.budgetTxn.deleteMany({ where: { userId, source: 'auto' } });
  return { restored: count };
}
