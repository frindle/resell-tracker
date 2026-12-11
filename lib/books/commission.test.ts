// Commission owed on an order: profit, posting lines, validation, link rules, payee totals. Pure; made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderPnl } from '../orderPnl.ts';
import { calcStats } from '../analytics.ts';
import { desiredBankEntries, type BankAcctForBooks } from './bankPostings.ts';
import { desiredCommissionEntries, checkCommission, checkCommissionPatch, commissionLinkRefusal, unpaidOnlyRefusal, payeeYearTotals, commissionPaymentAccount, isRealDay } from './commission.ts';
import { CHART_BY_KEY } from './chart.ts';
import { formatReconcileSummary } from './reconcileSummary.ts';

const GO = '2027-01-01';
const money = { salePrice: 100, cost: 60, shippingCost: 0, cashbackAmount: 2 };

// ---- profit ----
test('a commission comes off the order profit and is in its effective cost', () => {
  const base = orderPnl(money);
  const c = orderPnl({ ...money, commissions: [{ amountCents: 1000 }] });
  assert.equal(base.profit, 42);
  assert.equal(c.commission, 10);
  assert.equal(c.profit, 32);
  assert.equal(c.effCost, base.effCost + 10);
  assert.equal(orderPnl({ ...money, commissions: [{ amountCents: 1000 }, { amountCents: 250 }] }).profit, 42 - 12.5);
  assert.equal(orderPnl({ ...money, commissions: [] }).profit, 42);
  assert.equal(orderPnl({ ...money, commissions: null }).profit, 42);
});

test('a commission is not scaled by the sent share of a gift card order', () => {
  const giftCards = [{ value: 50, ccSubmittedAt: new Date() }, { value: 50, ccSubmittedAt: null }];
  const a = orderPnl({ ...money, giftCards });
  const b = orderPnl({ ...money, giftCards, commissions: [{ amountCents: 1000 }] });
  assert.ok(a.share < 1);
  assert.ok(Math.abs(a.profit - b.profit - 10) < 1e-9);
});

test('calcStats: profit and cost include the commission; the cost-per-point numerator does not', () => {
  const o = { ...money, portalCashback: null, amexOfferDollars: null, amexOfferPoints: null, platform: 'amazon', card: null };
  const a = calcStats([o]);
  const b = calcStats([{ ...o, commissions: [{ amountCents: 1000 }] }]);
  assert.ok(Math.abs(a.profit - b.profit - 10) < 1e-9);
  assert.ok(Math.abs(b.cost - a.cost - 10) < 1e-9);
  assert.equal(b.pointCost, a.pointCost);
});

// ---- postings ----
const c1 = { id: 7, orderId: 3, amountCents: 1000, payee: 'Example Payee', date: '2027-02-01' };
const sum = (lines: { amountCents: number }[]) => lines.reduce((n, l) => n + l.amountCents, 0);

test('recording posts an expense and a payable, balanced, on the exp_commissions account', () => {
  const [e] = desiredCommissionEntries([c1], GO);
  assert.equal(e.sourceKey, 'commission:7');
  assert.equal(e.source, 'commission');
  assert.deepEqual(e.lines.map(l => [l.account, l.amountCents, l.orderId]), [['exp_commissions', 1000, 3], ['commissions_payable', -1000, 3]]);
  assert.equal(sum(e.lines), 0);
  assert.equal(CHART_BY_KEY.get('exp_commissions')?.line, '10');
  assert.equal(CHART_BY_KEY.get('commissions_payable')?.type, 'liability');
  assert.ok(!JSON.stringify(e).includes('Example Payee'), 'the payee name is not written into the books');
});

test('a commission dated before go-live posts nothing', () => {
  assert.deepEqual(desiredCommissionEntries([{ ...c1, date: '2026-12-31' }], GO), []);
});

const accts: BankAcctForBooks[] = [{ id: 1, creditCardId: null, ledgerAccountId: 50 }];
const row = (id: number, amountCents: number, postedDate = '2027-02-05') => ({ id, accountId: 1, postedDate, amountCents, pending: false, description: 'ZELLE TO EXAMPLE' });
const bank = (rows: ReturnType<typeof row>[], links: { txnId: number; kind: string; refId: number; amountCents: number }[], commissionDays?: Map<number, string>) =>
  desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO, commissionDays });

test('the bank row that pays it clears the payable and posts no second expense', () => {
  const out = bank([row(1, -1000)], [{ txnId: 1, kind: 'commission', refId: 7, amountCents: 1000 }], new Map([[7, c1.date]]));
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].lines.map(l => [l.account, l.amountCents]), [['commissions_payable', 1000], [50, -1000]]);
  assert.ok(!out[0].lines.some(l => l.account === 'exp_commissions'));
  // Together: the expense is counted once and the payable nets to zero.
  const all = [...desiredCommissionEntries([c1], GO), ...out].flatMap(e => e.lines);
  const by = (k: string) => sum(all.filter(l => l.account === k));
  assert.equal(by('exp_commissions'), 1000);
  assert.equal(by('commissions_payable'), 0);
});

test('an unlinked row (undo) posts nothing for the commission, so the payable stays open', () => {
  assert.deepEqual(bank([row(1, -1000)], [], new Map([[7, c1.date]])), []);
});

test('the payment is the expense only when the commission is gone; a pre-go-live one clears opening equity', () => {
  assert.equal(commissionPaymentAccount(undefined, GO), 'exp_commissions');
  assert.equal(commissionPaymentAccount('2026-12-01', GO), 'opening_balance_equity');
  assert.equal(commissionPaymentAccount('2027-02-01', GO), 'commissions_payable');
  const gone = bank([row(1, -1000)], [{ txnId: 1, kind: 'commission', refId: 7, amountCents: 1000 }], new Map());
  assert.deepEqual(gone[0].lines.map(l => l.account), ['exp_commissions', 50]);
});

test('a commission link on a credit, a pending row or an unmapped account posts nothing', () => {
  const l = [{ txnId: 1, kind: 'commission', refId: 7, amountCents: 1000 }];
  const days = new Map([[7, c1.date]]);
  assert.deepEqual(bank([row(1, 1000)], l, days), []);
  assert.deepEqual(bank([{ ...row(1, -1000), pending: true }], l, days), []);
  assert.deepEqual(desiredBankEntries({ rows: [row(1, -1000)], links: l, accounts: [{ id: 1, creditCardId: null, ledgerAccountId: null }], orderDays: new Map(), goLive: GO, commissionDays: days }), []);
});

// ---- validation ----
test('checkCommission: amount is a whole number of cents above 0, payee 1-80 characters', () => {
  assert.deepEqual(checkCommission({ amountCents: 1000, payee: '  Example   Payee ' }), { ok: true, amountCents: 1000, payee: 'Example Payee' });
  for (const a of [0, -5, 10.5, NaN, Infinity, '1000', null, undefined, 2 ** 60]) assert.equal(checkCommission({ amountCents: a, payee: 'Example Payee' }).ok, false, String(a));
  for (const p of ['', '   ', 'x'.repeat(81), 5, null, undefined]) assert.equal(checkCommission({ amountCents: 1000, payee: p }).ok, false, String(p));
  assert.equal(checkCommission({ amountCents: 1, payee: 'x'.repeat(80) }).ok, true);
});

test('checkCommissionPatch: present fields are checked, an empty edit is refused', () => {
  assert.deepEqual(checkCommissionPatch({ amountCents: 500 }), { ok: true, amountCents: 500 });
  assert.deepEqual(checkCommissionPatch({ payee: ' Example Payee ' }), { ok: true, payee: 'Example Payee' });
  assert.equal(checkCommissionPatch({}).ok, false);
  assert.equal(checkCommissionPatch({ amountCents: 0 }).ok, false);
  assert.equal(checkCommissionPatch({ payee: '' }).ok, false);
});

test('isRealDay: only real calendar days', () => {
  for (const d of ['2027-02-28', '2028-02-29', '2026-12-31', '2027-01-01']) assert.equal(isRealDay(d), true, d);
  for (const d of ['2026-13-45', '2026-02-30', '2027-02-29', '2026-00-10', '2026-04-31', '2026-1-1', '', '2026-02-3x', 20260101, null, undefined]) assert.equal(isRealDay(d), false, String(d));
});

test('a date is optional but must be a real day, on create and on edit', () => {
  assert.deepEqual(checkCommission({ amountCents: 500, payee: 'Example Payee' }), { ok: true, amountCents: 500, payee: 'Example Payee' });
  assert.deepEqual(checkCommission({ amountCents: 500, payee: 'Example Payee', date: '2027-02-02' }), { ok: true, amountCents: 500, payee: 'Example Payee', date: '2027-02-02' });
  assert.equal(checkCommission({ amountCents: 500, payee: 'Example Payee', date: '2026-13-45' }).ok, false);
  assert.equal(checkCommission({ amountCents: 500, payee: 'Example Payee', date: '2026-02-30' }).ok, false);
  assert.deepEqual(checkCommissionPatch({ date: '2027-03-04' }), { ok: true, date: '2027-03-04' });
  assert.equal(checkCommissionPatch({ date: '2027-02-30' }).ok, false);
});

test('linking: a row before go-live cannot pay a commission on/after go-live; bank posting off refuses too', () => {
  const ok = { txnAmountCents: -1000, mapped: true, alreadyPaid: false, goLive: GO };
  const post = { amountCents: 1000, date: '2027-02-02' }, pre = { amountCents: 1000, date: '2026-12-15' };
  assert.equal(commissionLinkRefusal({ ...ok, commission: post, txnDay: '2026-12-20' })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, commission: post, txnDay: '2027-01-01' }), null);
  assert.equal(commissionLinkRefusal({ ...ok, commission: post, txnDay: '2027-01-15' }), null, 'a row before the commission date, both after go-live: fine');
  assert.equal(commissionLinkRefusal({ ...ok, commission: pre, txnDay: '2026-12-20' }), null, 'both before go-live: nothing posts either side');
  assert.equal(commissionLinkRefusal({ ...ok, commission: pre, txnDay: '2027-02-10' }), null, 'commission before go-live, row after: clears opening balance equity');
  assert.equal(commissionLinkRefusal({ ...ok, commission: post, txnDay: '2027-02-10', bankPostingOff: true })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, commission: pre, txnDay: '2027-02-10', bankPostingOff: true }), null, 'nothing was posted for it, so nothing is left open');
});

// ---- link rules ----
test('linking: a debit of exactly the amount to an unpaid commission on a mapped account; nothing else', () => {
  const ok = { txnAmountCents: -1000, mapped: true, commission: { amountCents: 1000 }, alreadyPaid: false };
  assert.equal(commissionLinkRefusal(ok), null);
  assert.equal(commissionLinkRefusal({ ...ok, txnAmountCents: -999 })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, txnAmountCents: -1001 })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, txnAmountCents: 1000 })?.status, 400);
  assert.equal(commissionLinkRefusal({ ...ok, mapped: false })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, alreadyPaid: true })?.status, 409);
  assert.equal(commissionLinkRefusal({ ...ok, commission: null })?.status, 404);
});

test('edit and delete are for an unpaid commission only', () => {
  assert.equal(unpaidOnlyRefusal(false, 'edit'), null);
  assert.equal(unpaidOnlyRefusal(false, 'delete'), null);
  assert.equal(unpaidOnlyRefusal(true, 'edit')?.status, 409);
  assert.equal(unpaidOnlyRefusal(true, 'delete')?.status, 409);
});

// ---- payee totals ----
test('payee year totals: paid by bank-row year, owed by recorded year, payees merged ignoring case and spacing', () => {
  const list = [
    { payee: 'Example Payee', amountCents: 1000, date: '2027-02-01', paidDate: '2027-02-10' },
    { payee: 'example  payee', amountCents: 500, date: '2027-03-01', paidDate: null },
    { payee: 'Example Payee', amountCents: 700, date: '2026-12-20', paidDate: '2027-01-03' }, // recorded last year, paid this year: paid in 2027
    { payee: 'Example Payee', amountCents: 300, date: '2027-12-30', paidDate: '2028-01-02' }, // paid next year: not in 2027
    { payee: 'Other Example', amountCents: 2500, date: '2027-04-01', paidDate: null },
  ];
  assert.deepEqual(payeeYearTotals(list, 2027), [
    { payee: 'Example Payee', paidCents: 1700, owedCents: 500, count: 3 },
    { payee: 'Other Example', paidCents: 0, owedCents: 2500, count: 1 },
  ]);
  assert.deepEqual(payeeYearTotals(list, 2028), [{ payee: 'Example Payee', paidCents: 300, owedCents: 0, count: 1 }]);
});

test('the reconcile summary counts commission entries with the costs', () => {
  const z = { posted: 0, reversed: 0, errors: [] };
  assert.match(formatReconcileSummary({ orders: z, costs: z, commissions: { ...z, posted: 2 }, bank: z }), /2 costs/);
});
