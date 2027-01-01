// tax.ts, taxSales.ts and the form check, on made-up numbers worked out by hand from the 2027 tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_TAX, estimateTax, yearPart, type TaxInput } from './tax.ts';
import { readClosedLots, readOpenLots } from './taxSales.ts';
import { parseCsvText } from './csv.ts';

const END = '2027-12-31';
const pay = (wages: number, withheld = 0, date = END) => [{ name: 'Acme', date, wagesCents: wages * 100, withheldCents: withheld * 100, stateWithheldCents: 0 }];
const est = (i: Partial<TaxInput>, business = 0, today = END) => estimateTax({ ...EMPTY_TAX, ...i }, business * 100, today);

test('wages only: standard deduction, then the brackets', () => {
  // 100,000 - 16,600 = 83,400: 1,280 + 4,707 + 6,902.50
  const e = est({ pay: pay(100_000, 14_000) });
  assert.deepEqual([e.year.taxableCents, e.incomeTaxCents, e.federalCents, e.leftCents], [8_340_000, 1_288_950, 1_288_950, 0]);
  assert.equal(est({ status: 'joint', pay: pay(100_000) }).incomeTaxCents, 750_400, '66,800: 2,560 + 4,944');
  assert.equal(est({ pay: pay(100_000), itemizedCents: 2_000_000, creditsCents: 100_000, statePct: 5 }).stateCents, 400_000, 'itemized wins when larger');
});

test('long-term gains fill the 0% and 15% rates on top of other income', () => {
  // taxable 63,400, of it 30,000 gains: 3,752 on the rest; 17,650 at 0% and 12,350 at 15%
  const e = est({ pay: pay(50_000), sales: [{ name: 'B', shortCents: 0, longCents: 3_000_000, asOf: END }] });
  assert.equal(e.incomeTaxCents, 560_450);
  assert.equal(est({ pay: pay(50_000), sales: [{ name: 'B', shortCents: 3_000_000, longCents: 0, asOf: END }] }).incomeTaxCents, 128_000 + 470_700 + 250_250, 'short-term is taxed like pay');
});

test('losses net against gains across brokerages, and at most 3,000 comes off other income', () => {
  const sale = (shortCents: number, longCents: number) => ({ name: 'B', shortCents, longCents, asOf: END });
  const base = est({ pay: pay(100_000) }).year.taxableCents;
  assert.equal(est({ pay: pay(100_000), sales: [sale(-900_000, 0), sale(0, 200_000)] }).year.taxableCents, base - 300_000);
  assert.equal(est({ status: 'separate', pay: pay(100_000), sales: [sale(-900_000, 0)] }).year.taxableCents, base - 150_000);
  assert.equal(est({ pay: pay(100_000), sales: [sale(-100_000, 300_000)] }).incomeTaxCents, 1_288_950 + 30_000, 'the 2,000 left over is long-term, at 15%');
});

test('business profit: self-employment tax, its half deducted, and the 20% deduction', () => {
  // 18,470 x 15.3% = 2,825.91; 20,000 - 1,412.96 - 16,600, less 20%, at 10%
  const e = est({}, 20_000);
  assert.deepEqual([e.selfEmploymentCents, e.incomeTaxCents], [282_591, 15_896]);
  // 50,000: half of 7,064.78 off, minus 16,600 = 29,867.61; 20% of that is less than 20% of the profit
  assert.equal(est({}, 50_000).year.taxableCents, 2_389_409);
  assert.equal(est({ pay: pay(192_300) }, 20_000).selfEmploymentCents, 53_563, 'over the wage base only Medicare is left');
  assert.equal(est({}, 300).selfEmploymentCents, 0);
  assert.equal(est({ pay: pay(50_000) }, -5_000).year.taxableCents, 2_840_000, 'a loss lowers other income');
  const high = est({ pay: pay(400_000) }, 40_000);
  assert.equal(high.year.taxableCents, 42_286_437, 'no 20% deduction far above the limit');
  assert.equal(high.highIncomeCents, 213_246, '0.9% of 236,940');
  assert.equal(est({ pay: pay(190_000), interestCents: 2_000_000 }).highIncomeCents, 38_000, '3.8% of the 10,000 above 200,000');
});

test('figures so far carry on at the same pace, from each pay stub\'s own date', () => {
  assert.equal(yearPart('2027-01-01'), 1 / 365); assert.equal(yearPart(END), 1); assert.equal(yearPart('2028-02-01'), 1);
  const e = est({ pay: pay(25_000, 3_000, '2027-03-14') }, 2_000, '2027-04-10'); // day 73 and day 100
  assert.deepEqual([e.year.wagesCents, e.year.withheldCents, e.year.businessCents, e.days], [12_500_000, 1_500_000, 730_000, 100]);
});

test('the next payment: 90% of this year or all of last year, a quarter at a time, less what was sent', () => {
  const i = { pay: pay(100_000, 2_000) }; // tax 12,889.50; 90% = 11,600.55; less 2,000 = 9,600.55
  assert.deepEqual(est(i, 0, '2027-04-15').next, { due: '2027-04-15', cents: 240_014 });
  assert.deepEqual(est({ ...i, paidCents: 240_000 }, 0, '2027-06-16').next, { due: '2027-09-15', cents: 480_041 });
  assert.deepEqual(est({ ...i, lastYearTaxCents: 600_000 }, 0, '2027-04-15').next, { due: '2027-04-15', cents: 100_000 });
  assert.equal(est({ ...i, lastYearTaxCents: 600_000, lastYearHigh: true }, 0, '2027-04-15').next!.cents, 115_000);
  assert.equal(est({ pay: pay(100_000, 12_000) }, 0, '2027-04-15').next!.cents, 0, 'under 1,000 left: no payment needed');
  assert.equal(est(i, 0, '2028-01-19').next, null);
});

const lots = (csv: string) => readClosedLots(parseCsvText(csv), 2027);
test('a closed lots file: term from a column, the dates or split columns; other years are left out', () => {
  assert.deepEqual(lots('Closed lots for account\n\nSymbol,Date Acquired,Date Sold,Proceeds,Cost Basis,Gain/Loss,Term\nAAA,01/05/2025,02/10/2027,"$1,500.0000",$1000.00,$500.00,Long Term\nBBB,01/05/2027,02/10/2027,900,1000,(100.00),Short Term\nCCC,01/05/2020,12/30/2026,5,1,4,Long\nTotal,,,2400,2000,400,\n'),
    { shortCents: -10_000, longCents: 50_000, rows: 2, otherYears: 1, unread: 0 });
  assert.deepEqual(lots('symbol,open date,close date,proceeds,cost\nAAA,2026-02-10,2027-02-10,110,100\nBBB,2026-02-09,2027-02-10,130,100\nCCC,Various,2027-02-10,130,100\n'),
    { shortCents: 1_000, longCents: 3_000, rows: 2, otherYears: 0, unread: 1 }, 'a year to the day is still short-term; no date and no term is not guessed');
  assert.deepEqual(lots('Date sold,Proceeds,Cost basis,Short-term gain/loss,Long-term gain/loss\n03/01/2027,100,80,20,--\n03/01/2027,100,70,--,30\n'),
    { shortCents: 2_000, longCents: 3_000, rows: 2, otherYears: 0, unread: 0 });
});

test('a disallowed wash sale loss is added back once', () => {
  const row = (gain: string) => `Date Sold,Proceeds,Cost Basis,Gain/Loss,Wash Sale Loss Disallowed,Term\n03/01/2027,900,1000,${gain},60,Short\n`;
  assert.equal(lots(row('-100'))!.shortCents, -4_000);
  assert.equal(lots(row('-40'))!.shortCents, -4_000);
  assert.equal(lots('Date,Description,Amount\n03/01/2027,Coffee,5\n'), null, 'not a closed lots file');
});

test('open lots: typed lines, a brokerage file, and lines that cannot be trusted', () => {
  const read = (s: string) => readOpenLots(parseCsvText(s));
  assert.deepEqual(read('abc, 3/14/2025, 10, $1500.00\n\nBRK.B\t').rows, [['ABC', '2025-03-14', 10, 1500]]);
  assert.deepEqual(read('ABC, 2025-03-14, 10, 1,500'), { rows: [], unread: 1 }, 'a comma inside a number');
  assert.deepEqual(read('My lots\nSymbol,Date Acquired,Quantity,Price,Cost/Share,Market Value,Cost Basis,Gain/Loss\nABC,03/14/2025,10,200,150,2000,"$1,500.00",500\nTotal,,,,,,,500'), { rows: [['ABC', '2025-03-14', 10, 1500]], unread: 1 });
  assert.deepEqual(read('Ticker,Shares,Purchase Date,Cost per share\nABC,0.5,2025-03-14,150').rows, [['ABC', '2025-03-14', 0.5, 75]]);
  assert.deepEqual(read('ABC, soon, 10, 5\nABC, 2025-03-14, -1, 5\nABC, 2025-03-14, 1,'), { rows: [], unread: 3 });
});
