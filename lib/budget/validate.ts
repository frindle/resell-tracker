// Hand-written request checks; every failure is a 400 BudgetError.
import { BudgetError } from './api.ts';
import { DAY_RE, MONTH_RE } from '../books/dates.ts';

/** A trimmed, non-empty string of at most `max` characters. */
export function str(v: unknown, max: number, field: string): string {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > max) throw new BudgetError(400, `${field} must be 1 to ${max} characters`);
  return v.trim();
}

export function cents(v: unknown, field: string, o: { min?: number } = {}): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || (o.min != null && v < o.min)) throw new BudgetError(400, `${field} must be a whole number of cents${o.min != null ? ` of at least ${o.min}` : ''}`);
  return v;
}

export function idList(v: unknown, max: number, field: string): number[] {
  if (!Array.isArray(v) || v.length > max || !v.every(x => Number.isInteger(x) && x > 0)) throw new BudgetError(400, `${field} must be a list of at most ${max} ids`);
  return v as number[];
}

export function monthParam(v: unknown): string {
  if (typeof v !== 'string' || !MONTH_RE.test(v)) throw new BudgetError(400, 'month must be YYYY-MM');
  return v;
}

export function dayParam(v: unknown): string {
  if (typeof v !== 'string' || !DAY_RE.test(v)) throw new BudgetError(400, 'date must be YYYY-MM-DD');
  return v;
}
