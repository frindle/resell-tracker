// Federal tax estimate for 2027 from the year's own figures. Pure: no database. An estimate, not a return and not advice.
// Figures: IRS 2027 inflation adjustments (Rev. Proc. 2026-35) and the 2027 Social Security wage base.
export const TAX_YEAR = 2027;
export type FilingStatus = 'single' | 'joint' | 'separate' | 'head';
/** The newest pay stub of one employer: year-to-date totals. */
export type Pay = { name: string; date: string; wagesCents: number; withheldCents: number; stateWithheldCents: number };
/** One brokerage's sales this year, gains and losses netted. */
export type Sales = { name: string; shortCents: number; longCents: number; asOf: string };
export type TaxInput = {
  status: FilingStatus; /** Flat state rate on taxable income; 0 = no state income tax. */ statePct: number;
  /** Itemized deductions; used only above the standard deduction. */ itemizedCents: number; creditsCents: number;
  lastYearTaxCents: number | null; /** Last year's income was over $150,000 ($75,000 filing separately). */ lastYearHigh: boolean;
  pay: Pay[]; interestCents: number; /** All dividends, the qualified ones included. */ dividendsCents: number; qualifiedCents: number;
  sales: Sales[]; /** Estimated payments already sent for this year. */ paidCents: number;
};
export const EMPTY_TAX: TaxInput = { status: 'single', statePct: 0, itemizedCents: 0, creditsCents: 0, lastYearTaxCents: null, lastYearHigh: false, pay: [], interestCents: 0, dividendsCents: 0, qualifiedCents: 0, sales: [], paidCents: 0 };

const RATES = [0.10, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
/** Dollars. tops: where each bracket but the last ends. gains: where the 15% and 20% rates start. high: additional Medicare and net investment tax. qbi: where the business deduction starts to shrink, and over what range. */
const LAW: Record<FilingStatus, { standard: number; tops: number[]; gains: [number, number]; high: number; qbi: [number, number]; lossCap: number }> = {
  single: { standard: 16_600, tops: [12_800, 52_025, 109_125, 208_325, 264_550, 661_375], gains: [51_050, 563_200], high: 200_000, qbi: [208_300, 75_000], lossCap: 3000 },
  joint: { standard: 33_200, tops: [25_600, 104_050, 218_250, 416_650, 529_100, 793_650], gains: [102_100, 633_600], high: 250_000, qbi: [416_600, 150_000], lossCap: 3000 },
  separate: { standard: 16_600, tops: [12_800, 52_025, 109_125, 208_325, 264_550, 396_825], gains: [51_050, 316_800], high: 125_000, qbi: [208_300, 75_000], lossCap: 1500 },
  head: { standard: 24_925, tops: [18_250, 69_650, 109_100, 208_300, 264_550, 661_350], gains: [68_350, 598_400], high: 200_000, qbi: [208_300, 75_000], lossCap: 3000 },
};
const SS_WAGE_BASE = 192_300;
/** January 15, 2028 is a Saturday and the Monday after is a holiday. */
export const DUE = ['2027-04-15', '2027-06-15', '2027-09-15', '2028-01-18'];

/** Tax on `amount` stacked on top of `from`, over brackets ending at `tops`. */
function stacked(from: number, amount: number, tops: readonly number[], rates: readonly number[]): number {
  let tax = 0, low = 0;
  for (let i = 0; i < rates.length; i++) {
    const top = tops[i] ?? Infinity;
    tax += Math.max(0, Math.min(from + amount, top) - Math.max(from, low)) * rates[i];
    low = top;
  }
  return tax;
}

const DAYS = 365;
/** How much of the year has passed at the end of `day`, 1/365 to 1. */
export function yearPart(day: string): number {
  const n = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${TAX_YEAR}-01-01T00:00:00Z`)) / 86_400_000) + 1;
  return Math.min(DAYS, Math.max(1, n)) / DAYS;
}

export type TaxEstimate = {
  /** Full-year figures: pay and business profit so far, carried on at the same pace. Gains, interest and dividends count as entered. */
  year: { wagesCents: number; withheldCents: number; businessCents: number; gainsCents: number; otherCents: number; taxableCents: number };
  incomeTaxCents: number; selfEmploymentCents: number; /** Additional Medicare and net investment income tax. */ highIncomeCents: number;
  federalCents: number; stateCents: number; stateWithheldCents: number;
  /** Federal tax not covered by withholding or payments already sent. */ leftCents: number;
  /** null once the last due date has passed. */ next: { due: string; cents: number } | null;
  days: number;
};

export function estimateTax(i: TaxInput, businessSoFarCents: number, today: string): TaxEstimate {
  const law = LAW[i.status], sum = (f: (p: Pay) => number) => i.pay.reduce((s, p) => s + f(p) / 100 / yearPart(p.date), 0);
  const wages = sum(p => p.wagesCents), withheld = sum(p => p.withheldCents), stateWithheld = sum(p => p.stateWithheldCents);
  const business = businessSoFarCents / 100 / yearPart(today);
  const interest = i.interestCents / 100, dividends = i.dividendsCents / 100, qualified = Math.min(dividends, i.qualifiedCents / 100);

  // shortcut: on a joint return the wage base is shared by both people here, which can understate Social Security tax; split wages by person if both have high pay
  const se = business * 0.9235 < 400 ? 0 : business * 0.9235;
  const seTax = 0.124 * Math.min(se, Math.max(0, SS_WAGE_BASE - wages)) + 0.029 * se, half = seTax / 2;

  let short = i.sales.reduce((s, x) => s + x.shortCents, 0) / 100, long = i.sales.reduce((s, x) => s + x.longCents, 0) / 100;
  const net = short + long;
  if (net <= 0) { short = Math.max(net, -law.lossCap); long = 0; } else if (short < 0) { long = net; short = 0; } else if (long < 0) { short = net; long = 0; }

  const agi = wages + business + interest + dividends + short + long - half;
  const beforeQbi = Math.max(0, agi - Math.max(law.standard, i.itemizedCents / 100));
  const pref = qualified + long;
  // no wages are paid by the businesses, so above the threshold the deduction shrinks to nothing over the range
  const qbi = Math.min(0.2 * Math.max(0, business - half), 0.2 * Math.max(0, beforeQbi - pref)) * (1 - Math.min(1, Math.max(0, beforeQbi - law.qbi[0]) / law.qbi[1]));
  const taxable = beforeQbi - qbi, atGains = Math.min(pref, taxable), ordinary = taxable - atGains;
  const incomeTax = Math.max(0, stacked(0, ordinary, law.tops, RATES) + stacked(ordinary, atGains, law.gains, [0, 0.15, 0.20]) - i.creditsCents / 100);
  const invest = interest + dividends + Math.max(0, net);
  const highIncome = 0.009 * Math.max(0, wages + se - law.high) + 0.038 * Math.min(Math.max(0, invest), Math.max(0, agi - law.high));
  const federal = incomeTax + seTax + highIncome, paid = i.paidCents / 100;

  // No penalty when withholding and payments reach 90% of this year's tax or 100% of last year's (110% above the income line), or when under $1,000 is left.
  const safe = Math.min(0.9 * federal, i.lastYearTaxCents == null ? Infinity : (i.lastYearTaxCents / 100) * (i.lastYearHigh ? 1.1 : 1));
  const each = federal - withheld < 1000 ? 0 : Math.max(0, safe - withheld) / 4;
  const n = DUE.findIndex(d => d >= today), c = (x: number) => Math.round(x * 100) || 0;
  return {
    year: { wagesCents: c(wages), withheldCents: c(withheld), businessCents: c(business), gainsCents: c(net), otherCents: c(interest + dividends), taxableCents: c(taxable) },
    incomeTaxCents: c(incomeTax), selfEmploymentCents: c(seTax), highIncomeCents: c(highIncome), federalCents: c(federal),
    stateCents: c(taxable * i.statePct / 100), stateWithheldCents: c(stateWithheld), leftCents: c(Math.max(0, federal - withheld - paid)),
    next: n < 0 ? null : { due: DUE[n], cents: c(Math.max(0, each * (n + 1) - paid)) },
    days: Math.round(yearPart(today) * DAYS),
  };
}
