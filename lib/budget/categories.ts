// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { CatKind, CategoryRow } from './types.ts';

export async function ensureSeed(_userId: number): Promise<void> { throw new BudgetError(501, 'not built'); }
export async function listCategories(_userId: number, _opts?: { archived?: boolean }): Promise<(CategoryRow & { txnCount: number; limitCents: number | null })[]> { throw new BudgetError(501, 'not built'); }
export async function createCategory(_userId: number, _b: { groupName: string; name: string; kind: CatKind; sort?: number }): Promise<CategoryRow> { throw new BudgetError(501, 'not built'); }
export async function updateCategory(_userId: number, _id: number, _b: { name?: string; groupName?: string; kind?: CatKind; sort?: number; archived?: boolean; rolloverOn?: boolean }): Promise<CategoryRow> { throw new BudgetError(501, 'not built'); }
export async function deleteCategory(_userId: number, _id: number): Promise<void> { throw new BudgetError(501, 'not built'); }
export async function mergeCategories(_userId: number, _fromId: number, _toId: number): Promise<{ moved: number }> { throw new BudgetError(501, 'not built'); }
