// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { AccountRow } from './types.ts';

export async function listAccounts(_userId: number): Promise<AccountRow[]> { throw new BudgetError(501, 'not built'); }
export async function patchAccount(_userId: number, _accountId: number, _p: { skip?: boolean; flip?: boolean }): Promise<AccountRow> { throw new BudgetError(501, 'not built'); }
