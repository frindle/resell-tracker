// The right store name, a note, another day, "someone else pays half", "reviewed" and "hidden" on budget charges. Never touches the bank row or the books.
import { prisma } from '../db';
import { isRealDay } from '../books/commission.ts';
import { BudgetError } from './api.ts';
import { inChunks, loadSlices } from './load.ts';
import { getPrefs, setPrefs } from './prefs.ts';
import { storeKey } from './storeKey.ts';
import { idList } from './validate.ts';

export type EditBody = { txnIds?: number[]; reviewed?: boolean; hidden?: boolean; name?: string | null; note?: string | null; date?: string | null; half?: boolean; halfStore?: boolean; shared?: number | null; covered?: number | null };

/** `reviewed` and `hidden` take many charges; the rest one. date or name null = the bank's again. halfStore sets or clears half for the whole store. shared and covered (cents) go with half on one charge. */
export async function editTxns(userId: number, b: EditBody): Promise<{ changed: number }> {
  const ids = [...new Set(idList(b.txnIds, 5000, 'txnIds'))];
  if (!ids.length) throw new BudgetError(400, 'nothing to change');
  for (const k of ['reviewed', 'hidden', 'half', 'halfStore'] as const) if (b[k] !== undefined && typeof b[k] !== 'boolean') throw new BudgetError(400, `${k} must be on or off`);
  const before = (await loadSlices(userId, { hidden: true, open: true, business: true })).rows;
  const byId = new Map(before.map(r => [r.txnId, r]));
  if (ids.some(id => !byId.has(id))) throw new BudgetError(404, 'not found');

  const data: { reviewed?: boolean; hidden?: boolean; name?: string | null; note?: string | null; date?: string | null; half?: boolean | null; sharedCents?: number | null; coveredCents?: number | null } = {};
  if (b.reviewed !== undefined) data.reviewed = b.reviewed;
  if (b.hidden !== undefined) data.hidden = b.hidden;
  if (['name', 'note', 'date', 'half', 'halfStore', 'shared', 'covered'].some(k => b[k as keyof EditBody] !== undefined)) {
    if (ids.length !== 1) throw new BudgetError(400, 'change one charge at a time');
    const row = byId.get(ids[0])!, prefs = await getPrefs(userId);
    let key = row.key;
    if (b.name !== undefined) {
      if (b.name !== null && (typeof b.name !== 'string' || b.name.trim().length > 100)) throw new BudgetError(400, 'a store name can hold 100 characters');
      const name = b.name?.trim() || null;
      data.name = name === row.bankDesc ? null : name;
      key = storeKey(data.name ?? row.bankDesc); // rules and half follow the right store
    }
    if (b.note !== undefined) {
      if (b.note !== null && (typeof b.note !== 'string' || b.note.length > 500)) throw new BudgetError(400, 'a note can hold 500 characters');
      data.note = b.note?.trim() || null;
    }
    if (b.date !== undefined) {
      if (b.date !== null && !(typeof b.date === 'string' && isRealDay(b.date))) throw new BudgetError(400, 'date is not valid');
      if (b.date && prefs.start && b.date < prefs.start) throw new BudgetError(400, `your budget starts on ${prefs.start}, so the date cannot be before that`);
      data.date = b.date === row.bankDate ? null : b.date;
    }
    const half = b.half ?? row.half;
    if (!half) { data.sharedCents = null; data.coveredCents = null; }
    else if (b.shared !== undefined || b.covered !== undefined) {
      const all = Math.abs(row.amountCents), shared = b.shared === undefined ? row.sharedCents : b.shared, covered = b.covered === undefined ? row.coveredCents : b.covered;
      if (shared != null && !(Number.isInteger(shared) && shared > 0 && shared <= all)) throw new BudgetError(400, 'the shared part must be more than zero and not more than the charge');
      if (covered != null && !(Number.isInteger(covered) && covered >= 0 && covered <= (shared ?? all))) throw new BudgetError(400, 'what was paid back cannot be more than the shared part');
      data.sharedCents = shared === all ? null : shared;
      data.coveredCents = covered || null;
    }
    if (b.half !== undefined || b.halfStore !== undefined) {
      const was = prefs.halfStores.includes(key), store = b.halfStore ?? was;
      if (store !== was) await setPrefs(userId, { halfStores: store ? [...prefs.halfStores, key] : prefs.halfStores.filter(k => k !== key) });
      data.half = half === store ? null : half;
    }
  }

  await prisma.$transaction(async tx => {
    for (const txnId of ids) await tx.budgetEdit.upsert({ where: { txnId }, create: { userId, txnId, ...data }, update: data });
  });
  await fitParts(userId, new Map(before.map(r => [r.txnId, Math.abs(r.countedCents)])));
  return { changed: ids.length };
}

/** A split has fixed amounts that add up to the counted amount. When that amount changed, its parts keep their proportions. */
async function fitParts(userId: number, was: Map<number, number>) {
  const now = new Map((await loadSlices(userId, { hidden: true, open: true, business: true })).rows.filter(r => was.has(r.txnId) && was.get(r.txnId) !== Math.abs(r.countedCents)).map(r => [r.txnId, Math.abs(r.countedCents)]));
  const parts = await inChunks([...now.keys()], ids => prisma.budgetTxn.findMany({ where: { userId, txnId: { in: ids } }, orderBy: { id: 'asc' } }));
  await prisma.$transaction(async tx => {
    for (const [txnId, total] of now) {
      const mine = parts.filter(p => p.txnId === txnId), fixed = mine.filter(p => p.amountCents != null);
      let left = total;
      for (const [i, p] of fixed.entries()) {
        const last = i === fixed.length - 1 && fixed.length === mine.length;
        const amountCents = last ? left : Math.max(1, Math.round(p.amountCents! * total / was.get(txnId)!));
        left -= amountCents;
        await tx.budgetTxn.update({ where: { id: p.id }, data: { amountCents: Math.max(1, amountCents) } });
      }
    }
  });
}
