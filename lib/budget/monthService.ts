// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { MonthPayload, TxnListRow } from './types.ts';

export async function getMonthPayload(_userId: number, _month: string, _today?: string): Promise<MonthPayload> { throw new BudgetError(501, 'not built'); }
export async function listTxns(_userId: number, _q: { month: string; categoryId?: number; uncategorised?: boolean; key?: string }): Promise<TxnListRow[]> { throw new BudgetError(501, 'not built'); }
export async function getLimits(_userId: number, _month: string): Promise<{ categoryId: number; standingCents: number | null; overrideCents: number | null }[]> { throw new BudgetError(501, 'not built'); }
export async function putLimit(_userId: number, _categoryId: number, _month: string, _limitCents: number | null): Promise<void> { throw new BudgetError(501, 'not built'); }
export async function suggestAndApply(_userId: number, _apply: boolean): Promise<{ suggestions: { categoryId: number; name: string; currentCents: number | null; suggestedCents: number; medianCents: number; monthsUsed: number }[]; applied: number }> { throw new BudgetError(501, 'not built'); }
// TrendsPayload lives in trends.ts (lane B); lane B types this properly.
export async function getTrends(_userId: number, _months: number): Promise<unknown> { throw new BudgetError(501, 'not built'); }
