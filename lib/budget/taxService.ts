import { getSetting, upsertSetting } from '../db';
import { PrismaStore } from '../books/prismaStore.ts';
import { scheduleC } from '../books/scheduleC.ts';
import { isRealDay } from '../books/commission.ts';
import { laDay } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { brokerView } from './taxBrokers.ts';
import { EMPTY_TAX, TAX_YEAR, estimateTax, type FilingStatus, type TaxInput } from './tax.ts';

const KEY = `budget.tax.${TAX_YEAR}`;

export async function getTaxInput(userId: number): Promise<TaxInput | null> {
  const v = (await getSetting(userId, KEY))?.value;
  if (!v) return null;
  try { return { ...EMPTY_TAX, ...JSON.parse(v) }; } catch { return null; }
}

/** The whole form, checked. Anything unknown is refused, never guessed. */
export function checkTaxInput(raw: unknown): TaxInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BudgetError(400, 'bad request');
  const b = raw as Record<string, unknown>;
  const cents = (v: unknown, name: string, min = 0) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > 1e11) throw new BudgetError(400, `${name} must be an amount`);
    return v;
  };
  const list = (v: unknown, name: string) => {
    if (!Array.isArray(v) || v.length > 20) throw new BudgetError(400, `${name} must be a list of at most 20`);
    return v.map(x => (x && typeof x === 'object' ? x : {}) as Record<string, unknown>);
  };
  const label = (v: unknown) => { const t = typeof v === 'string' ? v.trim().slice(0, 60) : ''; if (!t) throw new BudgetError(400, 'every line needs a name'); return t; };
  const day = (v: unknown) => { if (!isRealDay(v) || !v.startsWith(`${TAX_YEAR}-`)) throw new BudgetError(400, `dates must be in ${TAX_YEAR}`); return v; };
  if (!['single', 'joint', 'separate', 'head'].includes(b.status as string)) throw new BudgetError(400, 'choose a filing status');
  if (typeof b.statePct !== 'number' || !(b.statePct >= 0 && b.statePct <= 20)) throw new BudgetError(400, 'the state rate must be 0 to 20 percent');
  const dividendsCents = cents(b.dividendsCents, 'dividends'), qualifiedCents = cents(b.qualifiedCents, 'qualified dividends');
  if (qualifiedCents > dividendsCents) throw new BudgetError(400, 'qualified dividends are part of all dividends, so they cannot be more');
  return {
    status: b.status as FilingStatus, statePct: b.statePct, itemizedCents: cents(b.itemizedCents, 'itemized deductions'), creditsCents: cents(b.creditsCents, 'credits'),
    lastYearTaxCents: b.lastYearTaxCents == null ? null : cents(b.lastYearTaxCents, "last year's tax"), lastYearHigh: b.lastYearHigh === true,
    pay: list(b.pay, 'pay').map(p => ({ name: label(p.name), date: day(p.date), wagesCents: cents(p.wagesCents, 'wages'), withheldCents: cents(p.withheldCents, 'tax withheld'), stateWithheldCents: cents(p.stateWithheldCents, 'state tax withheld') })),
    interestCents: cents(b.interestCents, 'interest'), dividendsCents, qualifiedCents,
    sales: list(b.sales, 'sales').map(s => ({ name: label(s.name), shortCents: cents(s.shortCents, 'short-term gains', -1e11), longCents: cents(s.longCents, 'long-term gains', -1e11), asOf: day(s.asOf) })),
    paidCents: cents(b.paidCents, 'payments sent'),
  };
}

/** Profit so far comes from the books' own entries of the year. Before the year starts there is nothing to estimate. */
export async function taxView(userId: number, now = new Date()) {
  const today = laDay(now), input = await getTaxInput(userId), lines = await new PrismaStore().ledgerLines(userId);
  const resellCents = scheduleC(lines, TAX_YEAR, 'resell').line31Cents, darkbloomCents = scheduleC(lines, TAX_YEAR, 'darkbloom').line31Cents;
  const brokers = await brokerView(userId), counted = brokers.flatMap(b => b.accounts.filter(a => a.taxable).map(a => ({ ...a, asOf: b.asOf })));
  const add = (k: 'interestCents' | 'dividendsCents') => counted.reduce((s, a) => s + a[k], 0);
  // Linked accounts are added to the typed figures, never written into the form.
  const all = input && { ...input, sales: [...input.sales, ...counted.map(a => ({ name: a.name, shortCents: a.shortCents, longCents: a.longCents, asOf: a.asOf }))], interestCents: input.interestCents + add('interestCents'), dividendsCents: input.dividendsCents + add('dividendsCents') };
  return {
    brokers, year: TAX_YEAR, today, input: input ?? EMPTY_TAX, saved: !!input, business: { resellCents, darkbloomCents },
    estimate: all && today >= `${TAX_YEAR}-01-01` ? estimateTax(all, resellCents + darkbloomCents, today) : null,
  };
}
export type TaxView = Awaited<ReturnType<typeof taxView>>;

export async function saveTaxInput(userId: number, raw: unknown): Promise<void> {
  await upsertSetting(userId, KEY, JSON.stringify(checkTaxInput(raw)));
}
