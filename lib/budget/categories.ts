// Category CRUD, merge and the default set. A category is only a label: nothing here touches bank rows or the books.
import { prisma, getSetting, upsertSetting } from '../db';
import { laDay } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { DEFAULT_CATEGORIES } from './defaults.ts';
import { loadSlices } from './load.ts';
import { str } from './validate.ts';
import type { CatKind, CategoryRow } from './types.ts';

const KINDS: CatKind[] = ['spending', 'income', 'excluded'];
const p2002 = (e: unknown) => (e as { code?: string } | null)?.code === 'P2002';

function aliasesOf(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; } catch { return []; }
}

type Row = { id: number; groupName: string; name: string; kind: string; sort: number; rolloverFrom: string | null; aliases: string; archivedAt: Date | null };
const toRow = (c: Row): CategoryRow => ({ id: c.id, groupName: c.groupName, name: c.name, kind: c.kind as CatKind, sort: c.sort, rolloverFrom: c.rolloverFrom, archived: c.archivedAt != null, aliases: aliasesOf(c.aliases) });

function kindOf(v: unknown): CatKind {
  if (!KINDS.includes(v as CatKind)) throw new BudgetError(400, 'kind must be spending, income or excluded');
  return v as CatKind;
}
function sortOf(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new BudgetError(400, 'sort must be a whole number');
  return v;
}

/** Takes no lock (the sync hook calls it inside the lock): rows are created one by one and a unique-name clash from a racing call is ignored. */
export async function ensureSeed(userId: number): Promise<void> {
  if ((await getSetting(userId, 'budget.seeded'))?.value === 'true') return;
  if ((await prisma.budgetCategory.count({ where: { userId } })) === 0) {
    for (const [i, c] of DEFAULT_CATEGORIES.entries()) {
      try { await prisma.budgetCategory.create({ data: { userId, ...c, sort: i * 10 } }); } catch (e) { if (!p2002(e)) throw e; }
    }
  }
  try { await upsertSetting(userId, 'budget.seeded', 'true'); } catch (e) { if (!p2002(e)) throw e; }   // a racing call wrote the same mark
}

export async function listCategories(userId: number, opts: { archived?: boolean } = {}): Promise<(CategoryRow & { txnCount: number; limitCents: number | null })[]> {
  const [cats, used, limits] = await Promise.all([
    prisma.budgetCategory.findMany({ where: { userId, ...(opts.archived ? {} : { archivedAt: null }) }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] }),
    prisma.budgetTxn.groupBy({ by: ['categoryId'], where: { userId }, _count: { _all: true } }),
    prisma.budgetLimit.findMany({ where: { userId, month: '' } }),
  ]);
  const count = new Map(used.map(u => [u.categoryId, u._count._all]));
  const limit = new Map(limits.map(l => [l.categoryId, l.limitCents]));
  return cats.map(c => ({ ...toRow(c), txnCount: count.get(c.id) ?? 0, limitCents: limit.get(c.id) ?? null }));
}

async function nameFree(userId: number, name: string, exceptId?: number): Promise<void> {
  const all = await prisma.budgetCategory.findMany({ where: { userId }, select: { id: true, name: true } });
  if (all.some(c => c.id !== exceptId && c.name.toLowerCase() === name.toLowerCase())) throw new BudgetError(409, 'name already used');
}

export async function createCategory(userId: number, b: { groupName: string; name: string; kind: CatKind; sort?: number }): Promise<CategoryRow> {
  const name = str(b.name, 60, 'name');
  const groupName = str(b.groupName, 40, 'group');
  const kind = kindOf(b.kind);
  await nameFree(userId, name);
  const sort = b.sort === undefined ? ((await prisma.budgetCategory.aggregate({ where: { userId }, _max: { sort: true } }))._max.sort ?? -10) + 10 : sortOf(b.sort);
  try {
    return toRow(await prisma.budgetCategory.create({ data: { userId, groupName, name, kind, sort } }));
  } catch (e) {
    if (p2002(e)) throw new BudgetError(409, 'name already used');
    throw e;
  }
}

export async function updateCategory(userId: number, id: number, b: { name?: string; groupName?: string; kind?: CatKind; sort?: number; archived?: boolean; rolloverOn?: boolean }): Promise<CategoryRow> {
  const cur = await prisma.budgetCategory.findFirst({ where: { id, userId } });
  if (!cur) throw new BudgetError(404, 'not found');
  const data: { name?: string; aliases?: string; groupName?: string; sort?: number; kind?: CatKind; archivedAt?: Date | null; rolloverFrom?: string | null } = {};
  if (b.name !== undefined) {
    const name = str(b.name, 60, 'name');
    await nameFree(userId, name, id);
    if (name !== cur.name) {
      data.name = name;
      const old = cur.name.toLowerCase();
      const aliases = aliasesOf(cur.aliases);
      if (old !== name.toLowerCase() && !aliases.includes(old)) data.aliases = JSON.stringify([...aliases, old]);
    }
  }
  if (b.groupName !== undefined) data.groupName = str(b.groupName, 40, 'group');
  if (b.sort !== undefined) data.sort = sortOf(b.sort);
  if (b.kind !== undefined) {
    const kind = kindOf(b.kind);
    // An income category takes money in only, so it cannot adopt a charge it already holds.
    if (kind === 'income' && cur.kind !== 'income' && (await loadSlices(userId, { history: true, hidden: true })).slices.some(s => s.categoryId === id && s.cents <= 0)) throw new BudgetError(409, 'it holds charges, so it cannot become income');
    data.kind = kind;
  }
  for (const v of [b.archived, b.rolloverOn]) if (v !== undefined && typeof v !== 'boolean') throw new BudgetError(400, 'archived and rolloverOn must be true or false');
  if (b.archived !== undefined) data.archivedAt = b.archived ? cur.archivedAt ?? new Date() : null;
  if (b.rolloverOn !== undefined) data.rolloverFrom = b.rolloverOn ? cur.rolloverFrom ?? laDay(new Date()).slice(0, 7) : null;
  try {
    return toRow(await prisma.budgetCategory.update({ where: { id }, data }));
  } catch (e) {
    if (p2002(e)) throw new BudgetError(409, 'name already used');
    throw e;
  }
}

export async function deleteCategory(userId: number, id: number): Promise<void> {
  if (!(await prisma.budgetCategory.findFirst({ where: { id, userId }, select: { id: true } }))) throw new BudgetError(404, 'not found');
  const [txns, rules] = await Promise.all([prisma.budgetTxn.count({ where: { userId, categoryId: id } }), prisma.budgetStoreRule.count({ where: { userId, categoryId: id } })]);
  if (txns || rules) throw new BudgetError(409, 'in use, archive or merge instead');
  await prisma.$transaction([
    prisma.budgetBill.updateMany({ where: { userId, categoryId: id }, data: { categoryId: null } }),
    prisma.budgetCategory.delete({ where: { id } }), // limits cascade
  ]);
}

const RANK: Record<string, number> = { user: 3, origin: 2, rule: 1, auto: 0 };

export async function mergeCategories(userId: number, fromId: number, toId: number): Promise<{ moved: number }> {
  if (fromId === toId) throw new BudgetError(400, 'pick two different categories');
  const [from, to] = await Promise.all([prisma.budgetCategory.findFirst({ where: { id: fromId, userId } }), prisma.budgetCategory.findFirst({ where: { id: toId, userId } })]);
  if (!from || !to) throw new BudgetError(404, 'not found');
  if (from.kind !== to.kind) throw new BudgetError(400, 'both categories must be the same type');
  return prisma.$transaction(async tx => {
    const mine = await tx.budgetTxn.findMany({ where: { userId, categoryId: fromId } });
    const theirs = new Map((await tx.budgetTxn.findMany({ where: { userId, categoryId: toId } })).map(t => [t.txnId, t]));
    for (const m of mine) {
      const t = theirs.get(m.txnId);
      if (!t) { await tx.budgetTxn.update({ where: { id: m.id }, data: { categoryId: toId } }); continue; }
      const amountCents = m.amountCents == null || t.amountCents == null ? null : m.amountCents + t.amountCents;
      const source = (RANK[m.source] ?? 0) > (RANK[t.source] ?? 0) ? m.source : t.source;
      await tx.budgetTxn.delete({ where: { id: m.id } });
      await tx.budgetTxn.update({ where: { id: t.id }, data: { amountCents, source } });
    }
    await tx.budgetStoreRule.updateMany({ where: { userId, categoryId: fromId }, data: { categoryId: toId } });
    await tx.budgetBill.updateMany({ where: { userId, categoryId: fromId }, data: { categoryId: toId } });
    const has = new Set((await tx.budgetLimit.findMany({ where: { userId, categoryId: toId } })).map(l => l.month));
    for (const l of await tx.budgetLimit.findMany({ where: { userId, categoryId: fromId } })) {
      if (!has.has(l.month)) await tx.budgetLimit.update({ where: { id: l.id }, data: { categoryId: toId } });
    }
    const aliases = [...new Set([...aliasesOf(to.aliases), from.name.toLowerCase(), ...aliasesOf(from.aliases)])];
    await tx.budgetCategory.update({ where: { id: toId }, data: { aliases: JSON.stringify(aliases) } });
    await tx.budgetCategory.update({ where: { id: fromId }, data: { archivedAt: from.archivedAt ?? new Date() } });
    return { moved: mine.length };
  });
}
