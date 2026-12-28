// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { ReviewPayload } from './types.ts';

export async function loadReview(_userId: number, _limit = 100): Promise<ReviewPayload> { throw new BudgetError(501, 'not built'); }
