import { prisma } from '../db';
import { laDay } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { goalProgress } from './goals.ts';
import { getPrefs } from './prefs.ts';
import { cents, dayParam, str } from './validate.ts';
import type { GoalRow } from './types.ts';

type GoalIn = { name: string; targetCents: number; bankAccountId?: number | null; manualCents?: number; dueDate?: string | null };

async function rowsOf(userId: number, goals: { id: number; name: string; targetCents: number; bankAccountId: number | null; manualCents: number; dueDate: string | null }[], today: string): Promise<GoalRow[]> {
  const flips = (await getPrefs(userId)).flipAccounts;
  const balances = new Map((await prisma.bankAccount.findMany({ where: { userId, id: { in: goals.flatMap(g => (g.bankAccountId == null ? [] : [g.bankAccountId])) } }, select: { id: true, balanceCents: true } }))
    .map((a): [number, number | null] => [a.id, a.balanceCents == null ? null : flips.includes(a.id) ? -a.balanceCents : a.balanceCents]));
  return goals.map(g => ({ ...g, ...goalProgress(g, g.bankAccountId == null ? null : balances.get(g.bankAccountId) ?? null, today) }));
}

const pick = (g: { id: number; name: string; targetCents: number; bankAccountId: number | null; manualCents: number; dueDate: string | null }) =>
  ({ id: g.id, name: g.name, targetCents: g.targetCents, bankAccountId: g.bankAccountId, manualCents: g.manualCents, dueDate: g.dueDate });

async function check(userId: number, b: Partial<GoalIn>): Promise<Partial<GoalIn>> {
  const out: Partial<GoalIn> = {};
  if (b.name !== undefined) out.name = str(b.name, 80, 'name');
  if (b.targetCents !== undefined) out.targetCents = cents(b.targetCents, 'targetCents', { min: 1 });
  if (b.manualCents !== undefined) out.manualCents = cents(b.manualCents, 'manualCents', { min: 0 });
  if (b.dueDate !== undefined) out.dueDate = b.dueDate === null ? null : dayParam(b.dueDate);
  if (b.bankAccountId !== undefined) {
    if (b.bankAccountId !== null && (!Number.isInteger(b.bankAccountId) || !(await prisma.bankAccount.findFirst({ where: { id: b.bankAccountId, userId }, select: { id: true } })))) throw new BudgetError(400, 'account not found');
    out.bankAccountId = b.bankAccountId;
  }
  return out;
}

export async function listGoals(userId: number, today = laDay(new Date())): Promise<GoalRow[]> {
  return rowsOf(userId, (await prisma.budgetGoal.findMany({ where: { userId }, orderBy: { id: 'asc' } })).map(pick), today);
}

export async function createGoal(userId: number, b: GoalIn): Promise<GoalRow> {
  const d = await check(userId, b);
  if (d.name === undefined || d.targetCents === undefined) throw new BudgetError(400, 'name and targetCents are required');
  const g = await prisma.budgetGoal.create({ data: { userId, ...d, name: d.name, targetCents: d.targetCents } });
  return (await rowsOf(userId, [pick(g)], laDay(new Date())))[0];
}

export async function updateGoal(userId: number, id: number, b: Partial<GoalIn>): Promise<GoalRow> {
  const d = await check(userId, b);
  if (!Number.isInteger(id) || !(await prisma.budgetGoal.findFirst({ where: { id, userId }, select: { id: true } }))) throw new BudgetError(404, 'goal not found');
  const g = await prisma.budgetGoal.update({ where: { id }, data: d });
  return (await rowsOf(userId, [pick(g)], laDay(new Date())))[0];
}

export async function deleteGoal(userId: number, id: number): Promise<void> {
  if (!Number.isInteger(id) || !(await prisma.budgetGoal.deleteMany({ where: { id, userId } })).count) throw new BudgetError(404, 'goal not found');
}
