// Stub: the owning lane replaces this file (keep the exported signatures).
import { BudgetError } from './api.ts';
import type { BillDecision, BillsPayload, Cadence } from './types.ts';

export async function getBills(_userId: number, _today?: string): Promise<BillsPayload> { throw new BudgetError(501, 'not built'); }
export async function decideBill(_userId: number, _key: string, _b: { action: 'confirm' | 'dismiss' | 'restore'; label?: string; amountCents?: number; cadence?: Cadence; nextDate?: string; categoryId?: number | null }): Promise<void> { throw new BudgetError(501, 'not built'); }
export async function addManualBill(_userId: number, _b: { label: string; amountCents: number; cadence: Cadence; nextDate: string; categoryId?: number | null }): Promise<BillDecision> { throw new BudgetError(501, 'not built'); }
export async function deleteManualBill(_userId: number, _key: string): Promise<void> { throw new BudgetError(501, 'not built'); }
