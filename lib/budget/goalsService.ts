// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { GoalRow } from './types.ts';

type GoalIn = { name: string; targetCents: number; bankAccountId?: number | null; manualCents?: number; dueDate?: string | null };

export async function listGoals(_userId: number, _today?: string): Promise<GoalRow[]> { throw new BudgetError(501, 'not built'); }
export async function createGoal(_userId: number, _b: GoalIn): Promise<GoalRow> { throw new BudgetError(501, 'not built'); }
export async function updateGoal(_userId: number, _id: number, _b: Partial<GoalIn>): Promise<GoalRow> { throw new BudgetError(501, 'not built'); }
export async function deleteGoal(_userId: number, _id: number): Promise<void> { throw new BudgetError(501, 'not built'); }
