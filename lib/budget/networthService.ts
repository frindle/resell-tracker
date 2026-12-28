// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { NetWorthPayload } from './types.ts';

export async function getNetWorth(_userId: number, _today?: string): Promise<NetWorthPayload> { throw new BudgetError(501, 'not built'); }
