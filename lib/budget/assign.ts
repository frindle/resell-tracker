// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { AssignResult, UndoToken } from './types.ts';

export async function assignTxns(_userId: number, _i: { txnIds?: number[]; key?: string; categoryId: number | null; parts?: { categoryId: number; amountCents: number | null }[]; always?: boolean }): Promise<AssignResult> { throw new BudgetError(501, 'not built'); }
export async function undoAssign(_userId: number, _token: UndoToken): Promise<{ restored: number }> { throw new BudgetError(501, 'not built'); }
export async function undoAutoSort(_userId: number): Promise<{ restored: number }> { throw new BudgetError(501, 'not built'); }
