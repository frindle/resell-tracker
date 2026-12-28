// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { ForecastPayload } from './types.ts';

export async function getForecast(_userId: number, _days: 30 | 60, _today?: string): Promise<ForecastPayload> { throw new BudgetError(501, 'not built'); }
