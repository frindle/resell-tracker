// "Ask your accountant": facts read from the year's figures, each with the question it leaves. No advice, no recommendation, no rate.
import type { LedgerLineRow } from '../types.ts';
import type { TallyMonth } from '../tally.ts';
import type { SalesTaxReport } from './salesTax.ts';
import { fmtCents as $ } from '../money.ts';

export type AccountantItem = { topic: string; fact: string; ask: string };

export type AccountantInput = {
  lines: readonly LedgerLineRow[]; tally: readonly TallyMonth[]; owner: boolean;
  yearCosts: readonly { category: string; amountCents: number; businessPct: number }[];
  darkbloomHardwareCents: number; cashbackCents: number; costcoRewardCents: number;
  salesTax: SalesTaxReport; taxFilledCents: number; loanCostCents: number;
  commissions: readonly { payee: string; amountCents: number }[];
  owedNotReceived: { cents: number; orders: number } | null;
  startUnknown: boolean;
};

export function accountantList(i: AccountantInput): AccountantItem[] {
  const out: AccountantItem[] = [];
  const total = (key: string) => i.lines.filter(l => l.systemKey === key).reduce((s, l) => s + l.amountCents, 0);
  const n = (x: number, one: string) => `${x} ${one}${x === 1 ? '' : 's'}`;
  const equipment = total('darkbloom_equipment'), dep = total('exp_depreciation');
  const hardware = i.yearCosts.filter(c => c.category === 'hardware').reduce((s, c) => s + Math.round((c.amountCents * c.businessPct) / 100), 0);
  if (equipment || dep || hardware || (i.owner && i.darkbloomHardwareCents)) {
    const parts = [`The books hold ${$(equipment)} of Darkbloom equipment bought this year and count ${$(dep)} of it as this year's cost, as monthly depreciation.`];
    if (i.darkbloomHardwareCents) parts.push(`Orders marked as Darkbloom hardware come to ${$(i.darkbloomHardwareCents)}.`);
    if (hardware) parts.push(`${$(hardware)} of costs typed in as hardware is counted in full as supplies (line 22).`);
    out.push({ topic: 'Equipment', fact: parts.join(' '), ask: 'Should each item be written off in full in the year it was put to use, or over several years? Are the federal and California answers different? Which day was each machine put to use?' });
  }
  if (i.cashbackCents || i.costcoRewardCents) out.push({
    topic: 'Card and portal rewards',
    fact: `Card cashback, portal cashback and Amex credits of ${$(i.cashbackCents)} on this year's orders are taken off the cost of the goods, less what returns took back. ${i.costcoRewardCents ? `Costco rewards of ${$(i.costcoRewardCents)} are not in the figures.` : 'Costco rewards are not in the figures.'} Card points are not in them either.`,
    ask: 'Is taking rewards off the cost of goods right for these, and should the rewards left out be counted?',
  });
  const t = i.salesTax;
  if (t.orders) out.push({
    topic: 'Sales tax paid on goods that were resold',
    fact: `Orders sold to groups carried ${$(t.taxCents)} of sales tax. For ${n(t.unknownOrders, 'order')} of ${t.orders} the tax is unknown. ${i.taxFilledCents ? `The card charges show ${$(i.taxFilledCents)} more than the recorded cost on orders with unknown tax; that is counted in their cost. ` : ''}Where an order's cost includes the tax, it is already part of the cost of goods.`,
    ask: 'Is a seller\'s permit needed, in which states, and can any tax already paid on resold goods be recovered? If some were recovered, how is the cost corrected?',
  });
  if (i.startUnknown) out.push({ topic: 'Stock on January 1', fact: 'The value of goods on hand at the start of the year is not known yet; only what older orders in the app show is counted.', ask: 'What ending inventory does last year\'s return show, and does it match the goods held on January 1?' });
  if (i.owedNotReceived?.orders) out.push({
    topic: 'Sales around year end',
    fact: `${n(i.owedNotReceived.orders, 'order')} worth ${$(i.owedNotReceived.cents)} had a sale price on December 31 and the group had not confirmed it has the goods. The figures count ${i.owedNotReceived.orders === 1 ? 'it' : 'them'} as sold this year.`,
    ask: 'On which day does a sale to a group count: when the price is agreed, when the group has the goods, or when it pays?',
  });
  const interest = total('exp_interest');
  if (i.loanCostCents || interest) out.push({
    topic: 'Loan interest and fees', fact: `The Loans page shows ${$(i.loanCostCents)} of interest and fees for the year. The worksheet counts ${$(interest)} of interest.`,
    ask: 'Which of these loans paid for the business, and how much of the interest belongs on the worksheet?',
  });
  if (i.commissions.length) {
    const by = new Map<string, number>();
    for (const c of i.commissions) by.set(c.payee, (by.get(c.payee) ?? 0) + c.amountCents);
    out.push({ topic: 'Commissions paid to people', fact: `Recorded for the year: ${[...by].sort((a, b) => b[1] - a[1]).map(([p, c]) => `${p} ${$(c)}`).join(', ')}.`, ask: 'Does any of these people need a form for the year?' });
  }
  const bankInterest = -(total('interest_income') + total('interest_resell') + total('interest_darkbloom'));
  if (bankInterest) out.push({ topic: 'Bank interest', fact: `${$(bankInterest)} of bank interest is kept off both worksheets.`, ask: 'Does it belong on Schedule B?' });
  const shared = i.lines.filter(l => l.business === 'shared' && l.type === 'expense').reduce((s, l) => s + l.amountCents, 0);
  if (shared) out.push({ topic: 'Costs shared by the two businesses', fact: `${$(shared)} of costs marked shared is counted in full on the Resell worksheet.`, ask: 'How should they be split?' });
  out.push({ topic: 'Not in the app', fact: 'The app keeps no record of miles driven, a home office, or phone and internet used for the business (unless typed in as a cost).', ask: 'Which of these apply, and what records are needed?' });
  return out;
}
