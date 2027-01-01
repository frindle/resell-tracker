// Bills: detected on read from the counted rows; only the user's decisions and manual bills are stored.
import { randomBytes } from 'node:crypto';
import { prisma } from '../db';
import { laDay, monthOf } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { monthsBetween } from './dates.ts';
import { loadSlices } from './load.ts';
import { chargesByBill, detectRecurring, mergeBills, oneRowPerTxn, realDay } from './recurring.ts';
import { cents, dayParam, str } from './validate.ts';
import type { BillDecision, BillsPayload, Cadence, CatKind } from './types.ts';

const CADENCES: Cadence[] = ['weekly', 'biweekly', 'semimonthly', 'monthly', 'quarterly', 'yearly'];
type BillIn = { label?: string; amountCents?: number; cadence?: Cadence; nextDate?: string; categoryId?: number | null; months?: (number | null)[] | null };

/** Slices as recurring rows: a slice in an excluded category is dropped by detectRecurring, an uncategorised one counts. */
export async function recurringRows(userId: number) {
  const { slices, categories } = await loadSlices(userId, { history: true });
  const kinds = new Map<number, CatKind>(categories.map(c => [c.id, c.kind]));
  return oneRowPerTxn(slices.map(s => ({ txnId: s.txnId, date: s.date, key: s.key, cents: s.cents, categoryKind: s.categoryId == null ? null : kinds.get(s.categoryId) ?? null })));
}

const toDecision = (r: { key: string; status: string; label: string | null; amountCents: number | null; cadence: string | null; nextDate: string | null; categoryId: number | null; months: string | null }): BillDecision =>
  ({ key: r.key, status: r.status as BillDecision['status'], label: r.label, amountCents: r.amountCents, cadence: r.cadence as Cadence | null, nextDate: r.nextDate, categoryId: r.categoryId, months: r.months ? JSON.parse(r.months) : null });

/** `showDismissed` lists the dismissed series as suggestions again, so the screen can offer Restore. */
export async function getBills(userId: number, today = laDay(new Date()), showDismissed = false): Promise<BillsPayload> {
  const rows = await recurringRows(userId);
  const decisions = (await prisma.budgetBill.findMany({ where: { userId } })).map(toDecision).filter(d => !(showDismissed && d.status === 'dismissed'));
  const first = rows.reduce<string | null>((m, r) => (m == null || r.date < m ? r.date : m), null);
  return { ...mergeBills(detectRecurring({ rows, today }), decisions, today, chargesByBill(rows)), monthsOfData: first ? monthsBetween(monthOf(first), monthOf(today)).length : 0 };
}

async function checkIn(userId: number, b: BillIn): Promise<Omit<BillIn, 'months'> & { months?: string | null }> {
  const out: Omit<BillIn, 'months'> & { months?: string | null } = {};
  if (b.label !== undefined) out.label = str(b.label, 60, 'label');
  if (b.amountCents !== undefined) { out.amountCents = cents(b.amountCents, 'amountCents'); if (out.amountCents === 0) throw new BudgetError(400, 'amountCents must not be 0'); }
  if (b.cadence !== undefined) { if (!CADENCES.includes(b.cadence)) throw new BudgetError(400, 'cadence is not valid'); out.cadence = b.cadence; }
  if (b.nextDate !== undefined) {
    out.nextDate = dayParam(b.nextDate);
    if (!realDay(out.nextDate)) throw new BudgetError(400, 'date is not valid');
  }
  if (b.categoryId != null) {
    if (!Number.isInteger(b.categoryId) || !(await prisma.budgetCategory.findFirst({ where: { id: b.categoryId, userId }, select: { id: true } }))) throw new BudgetError(400, 'category not found');
    out.categoryId = b.categoryId;
  } else if (b.categoryId === null) out.categoryId = null;
  if (b.months === null) out.months = null;
  else if (b.months !== undefined) {
    if (!Array.isArray(b.months) || b.months.length !== 12 || b.months.some(c => c !== null && (!Number.isInteger(c) || c <= 0 || c > 1e9))) throw new BudgetError(400, 'months must be 12 amounts above zero, or empty');
    out.months = b.months.some(c => c !== null) ? JSON.stringify(b.months) : null;
  }
  return out;
}

export async function decideBill(userId: number, key: string, b: { action: 'confirm' | 'dismiss' | 'restore'; label?: string; amountCents?: number; cadence?: Cadence; nextDate?: string; categoryId?: number | null; months?: (number | null)[] | null }): Promise<void> {
  const k = str(key, 200, 'key');
  const manual = k.startsWith('m:');
  const existing = await prisma.budgetBill.findFirst({ where: { userId, key: k } });
  if (b.action === 'restore') {
    if (manual) throw new BudgetError(400, 'a manual bill is deleted, not restored');
    await prisma.budgetBill.deleteMany({ where: { userId, key: k } });
  } else if (b.action === 'dismiss') {
    if (manual) throw new BudgetError(400, 'a manual bill is deleted, not dismissed');
    await prisma.budgetBill.upsert({ where: { userId_key: { userId, key: k } }, create: { userId, key: k, status: 'dismissed' }, update: { status: 'dismissed' } });
  } else if (b.action === 'confirm') {
    const d = await checkIn(userId, b);
    if (manual) {
      if (existing?.status !== 'manual') throw new BudgetError(404, 'bill not found');
      await prisma.budgetBill.update({ where: { id: existing.id }, data: d });
    } else {
      await prisma.budgetBill.upsert({ where: { userId_key: { userId, key: k } }, create: { userId, key: k, status: 'confirmed', ...d }, update: { status: 'confirmed', ...d } });
    }
  } else throw new BudgetError(400, 'action must be confirm, dismiss or restore');
}

export async function addManualBill(userId: number, b: { label: string; amountCents: number; cadence: Cadence; nextDate: string; categoryId?: number | null; months?: (number | null)[] | null }): Promise<BillDecision> {
  const d = await checkIn(userId, b);
  if (d.label === undefined || d.amountCents === undefined || d.cadence === undefined || d.nextDate === undefined) throw new BudgetError(400, 'label, amountCents, cadence and nextDate are required');
  const row = await prisma.budgetBill.create({ data: { userId, key: `m:${randomBytes(4).toString('hex')}`, status: 'manual', ...d } });
  return toDecision(row);
}

export async function deleteManualBill(userId: number, key: string): Promise<void> {
  const r = key.startsWith('m:') ? await prisma.budgetBill.deleteMany({ where: { userId, key, status: 'manual' } }) : { count: 0 };
  if (!r.count) throw new BudgetError(404, 'bill not found');
}
