// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { CatKind, CsvRowIn, ImportResponse } from './types.ts';

export async function runImport(_userId: number, _i: { rows: CsvRowIn[]; flip?: boolean | null; kindOverrides?: Record<string, CatKind>; dryRun: boolean }): Promise<ImportResponse> { throw new BudgetError(501, 'not built'); }
