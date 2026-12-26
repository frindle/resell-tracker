// Pure tests for charges that are a whole store receipt (the order's part, the rest Personal), late charges, other-shop
// names, cost-is-total orders, rewards redemptions and posted copies. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  suggestReceiptCharges, suggestLateCharges, suggestAll, costcoReceiptNumber, costcoWarehouseOf, isBareCostco, namesOtherShop, costIsChargeTotal,
  expectedChargeCents, oldestFirstPartial, REWARDS_REDEMPTION,
  type MatchTxn, type MatchOrder, type MatchAccount, type CardLastFours, type MatchReceipt,
} from './match.ts';
import { postedCopies, sameMerchant } from './bank/dedupe.ts';

const acct: MatchAccount[] = [{ id: 1, last4: null, creditCardId: 7 }, { id: 2, last4: null, creditCardId: 8 }];
const fours: CardLastFours = new Map();
const tx = (o: Partial<MatchTxn> & { id: number; amountCents: number; postedDate: string }): MatchTxn =>
  ({ accountId: 1, description: 'COSTCO WHSE #0999', matchStatus: 'unmatched', ...o });
// A made-up warehouse receipt number: warehouse 0999, register 012, transaction 0345, 2027-03-04 14:05.
const RCPT = '210999012034527030414' + '05';
const ord = (o: Partial<MatchOrder> & { id: number }): MatchOrder => ({
  platform: 'Costco', orderNumber: RCPT, orderDate: '2027-03-04', cardId: 7, cost: 159.98, shippingCost: 0, insuranceCost: 0,
  taxAmount: null, subtotalAmount: null, cancelled: false, ...o,
});

test('receipt number: warehouse and day; warehouse of a charge', () => {
  assert.deepEqual(costcoReceiptNumber(RCPT), { warehouse: '0999', day: '2027-03-04' });
  assert.equal(costcoReceiptNumber('111-2222222-3333331'), null);
  assert.equal(costcoReceiptNumber(null), null);
  assert.equal(costcoWarehouseOf('COSTCO WHSE #0999 SOMEWHERE'), '0999');
  assert.equal(costcoWarehouseOf('COSTCO WHSE#0999'), '0999');
  assert.equal(costcoWarehouseOf('COSTCO GAS #0999'), null);
});

test('receipt total: a charge of the whole receipt splits the order part and the rest Personal, certain', () => {
  const r: MatchReceipt[] = [{ orderId: 1, totalCents: 22628, date: '2027-03-04' }];
  const out = suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05' })], acct, [ord({ id: 1 })], r, fours);
  assert.deepEqual(out, [{ txnId: 10, orderId: 1, orderCents: 15998, personalCents: 6630, certain: true, from: 'total' }]);
});

test('receipt total: two rows of the same total are offered, not certain', () => {
  const r: MatchReceipt[] = [{ orderId: 1, totalCents: 22628, date: '2027-03-04' }];
  const rows = [tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05' }), tx({ id: 11, amountCents: -22628, postedDate: '2027-03-06' })];
  const out = suggestReceiptCharges(rows, acct, [ord({ id: 1 })], r, fours);
  assert.equal(out.length, 2);
  assert.ok(out.every(s => !s.certain));
});

test('receipt total: wrong shop, other card, too late, too early, order already paid or not less than the charge: nothing', () => {
  const r: MatchReceipt[] = [{ orderId: 1, totalCents: 22628, date: '2027-03-04' }];
  const one = (t: Partial<MatchTxn>, o: Partial<MatchOrder> = {}) =>
    suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', ...t })], acct, [ord({ id: 1, ...o })], r, fours);
  assert.deepEqual(one({ description: 'AMAZON MKTPL*AB12CD' }), []);
  assert.deepEqual(one({ accountId: 2 }), []);
  assert.deepEqual(one({ postedDate: '2027-03-13' }), []);
  assert.deepEqual(one({ postedDate: '2027-03-03' }), []);
  assert.deepEqual(one({}, { linkedCents: 15998 }), []);
  assert.deepEqual(one({}, { cost: 226.28 }), []);
  assert.deepEqual(one({ amountCents: -22629 }), []);
  assert.deepEqual(one({}, { cancelled: true }), []);
});

test('warehouse: no total read, the one charge from the same warehouse 0-3 days after is certain', () => {
  const rows = [tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05' })];
  assert.deepEqual(suggestReceiptCharges(rows, acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse'),
    [{ txnId: 10, orderId: 1, orderCents: 15998, personalCents: 6630, certain: true, from: 'warehouse' }]);
  assert.deepEqual(suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', description: 'COSTCO WHSE #0123' })], acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse'), []);
  assert.deepEqual(suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-08' })], acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse'), []);
  assert.deepEqual(suggestReceiptCharges(rows, acct, [ord({ id: 1 })], [], fours, new Set([1]), 'warehouse'), []);
});

test('warehouse: two charges that fit one receipt are not certain', () => {
  const rows = [tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05' }), tx({ id: 11, amountCents: -30000, postedDate: '2027-03-06' })];
  const out = suggestReceiptCharges(rows, acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse');
  assert.equal(out.length, 2);
  assert.ok(out.every(s => !s.certain));
});

test('bare Costco name: same card, receipt 0-3 days before gives a split, never certain', () => {
  const bare = (o: Partial<MatchTxn> = {}) => tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', description: 'Costco', ...o });
  const run = (rows: MatchTxn[], orders = [ord({ id: 1 })]) => suggestReceiptCharges(rows, acct, orders, [], fours, new Set(), 'warehouse');
  const want = [{ txnId: 10, orderId: 1, orderCents: 15998, personalCents: 6630, certain: false, from: 'warehouse', bare: true }];
  assert.deepEqual(run([bare()]), want);
  assert.equal(run([bare({ postedDate: '2027-03-04' })]).length, 1);
  assert.deepEqual(run([bare({ postedDate: '2027-03-07', description: 'COSTCO' })]), want);
  assert.deepEqual(run([bare({ description: 'Costco Wholesale' })]), want);
  // the bare name has no warehouse, so a receipt from any warehouse fits
  assert.deepEqual(run([bare()], [ord({ id: 1, orderNumber: '210123012034527030414' + '05' })]), want);
  const s = suggestAll([bare()], acct, [ord({ id: 1 })], fours, new Set(), {});
  assert.deepEqual(s.get(10), { kind: 'receipt_split', orderId: 1, orderCents: 15998, personalCents: 6630, certain: false, from: 'warehouse', bare: true });
});

test('bare Costco name: two trips a day apart with charges posting after both are not offered (the fit is not unique)', () => {
  const orders = [ord({ id: 1, orderNumber: RCPT.replace('270304', '270301') }), ord({ id: 2, orderNumber: RCPT.replace('270304', '270302') })];
  const rows = [
    tx({ id: 10, amountCents: -22628, postedDate: '2027-03-02', description: 'Costco' }),
    tx({ id: 11, amountCents: -22628, postedDate: '2027-03-03', description: 'Costco' }),
  ];
  assert.deepEqual(suggestReceiptCharges(rows, acct, orders, [], fours, new Set(), 'warehouse'), []);
});

test('bare Costco name: two trips far apart, each charge fitting only its own receipt, are both offered', () => {
  const orders = [ord({ id: 1, orderNumber: RCPT.replace('270304', '270301') }), ord({ id: 2, orderNumber: RCPT.replace('270304', '270320') })];
  const rows = [
    tx({ id: 10, amountCents: -22628, postedDate: '2027-03-02', description: 'Costco' }),
    tx({ id: 11, amountCents: -22628, postedDate: '2027-03-21', description: 'Costco' }),
  ];
  const out = suggestReceiptCharges(rows, acct, orders, [], fours, new Set(), 'warehouse');
  assert.deepEqual(out.map(r => [r.txnId, r.orderId, r.bare]), [[10, 1, true], [11, 2, true]]);
});

test('bare Costco name: other card, receipt 4+ days before, receipt after the charge, or the order total itself gives none', () => {
  const run = (t: Partial<MatchTxn>) => suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', description: 'Costco', ...t })], acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse');
  assert.deepEqual(run({ accountId: 2 }), []);
  assert.deepEqual(run({ postedDate: '2027-03-08' }), []);
  assert.deepEqual(run({ postedDate: '2027-03-03' }), []);
  assert.deepEqual(run({ amountCents: -15998 }), []);
});

test('bare Costco name: look-alikes (gas, website, other shop) do not match; a numbered warehouse row still needs its warehouse', () => {
  assert.equal(isBareCostco('Costco'), true);
  assert.equal(isBareCostco('COSTCO GAS #0999'), false);
  assert.equal(isBareCostco('WWW COSTCO COM 800-955-2292 WA'), false);
  assert.equal(isBareCostco('Costcorp'), false);
  for (const description of ['COSTCO GAS', 'COSTCO GAS #0999', 'WWW COSTCO COM', 'Sams Club', 'COSTCO WHSE #0123']) {
    assert.deepEqual(suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', description })], acct, [ord({ id: 1 })], [], fours, new Set(), 'warehouse'), [], description);
  }
});

test('bare Costco name: two orders fit one row, nothing is offered (the fit is not unique)', () => {
  const o2 = ord({ id: 2, orderNumber: '210999012034627030414' + '05' });
  const out = suggestReceiptCharges([tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05', description: 'Costco' })], acct, [ord({ id: 1 }), o2], [], fours, new Set(), 'warehouse');
  assert.deepEqual(out, []);
});

test('suggestAll: a receipt total wins over the 1:1 tax-window pass, and the warehouse pass fills a row nothing else took', () => {
  // cost 203.00: 22628 is inside cost..cost+11.5%, so 2a alone would call it the whole charge.
  const o = ord({ id: 1, cost: 203 });
  const rows = [tx({ id: 10, amountCents: -22628, postedDate: '2027-03-05' })];
  const withR = suggestAll(rows, acct, [o], fours, new Set(), { receipts: [{ orderId: 1, totalCents: 22628, date: null }] });
  assert.equal(withR.get(10)?.kind, 'order');
  const o2 = ord({ id: 1 });
  const s = suggestAll(rows, acct, [o2], fours, new Set(), { receipts: [{ orderId: 1, totalCents: 22628, date: null }] });
  assert.deepEqual(s.get(10), { kind: 'receipt_split', orderId: 1, orderCents: 15998, personalCents: 6630, certain: true, from: 'total' });
  const w = suggestAll(rows, acct, [o2], fours, new Set(), {});
  assert.deepEqual(w.get(10), { kind: 'receipt_split', orderId: 1, orderCents: 15998, personalCents: 6630, certain: true, from: 'warehouse' });
});

test('late charge: exact amount and shop, 8-21 days after the order', () => {
  const o = ord({ id: 1, platform: 'Amazon', orderNumber: null, cost: 54.3, costIsTotal: true, orderDate: '2027-03-01' });
  const t = (d: string, desc = 'AMAZON MKTPL*AB12CD') => [tx({ id: 10, amountCents: -5430, postedDate: d, description: desc })];
  assert.deepEqual(suggestLateCharges(t('2027-03-12'), acct, [o], fours), [{ txnId: 10, candidates: [{ orderId: 1, exact: true }] }]);
  assert.deepEqual(suggestLateCharges(t('2027-03-05'), acct, [o], fours), []);
  assert.deepEqual(suggestLateCharges(t('2027-03-25'), acct, [o], fours), []);
  assert.deepEqual(suggestLateCharges(t('2027-03-12', 'COSTCO WHSE #0999'), acct, [o], fours), []);
  assert.deepEqual(suggestLateCharges(t('2027-03-12'), acct, [{ ...o, costIsTotal: false }], fours), []);
});

test('another shop named in the description is never this order', () => {
  assert.equal(namesOtherShop('Costco', 'AMAZON RETA* AB12CD34 WWW.AMAZON.COWA'), true);
  assert.equal(namesOtherShop('Amazon', 'AMAZON RETA* AB12CD34 WWW.AMAZON.COWA'), false);
  assert.equal(namesOtherShop('Costco', 'SQ *SOME CAFE'), false);
});

test('cost is the charge total for Amazon and Walmart order pages only', () => {
  assert.equal(costIsChargeTotal('Amazon', 'https://www.amazon.com/your-orders/order-details?orderID=111-2222222-3333331'), true);
  assert.equal(costIsChargeTotal('Walmart', 'https://www.walmart.com/orders/2000000000000'), true);
  assert.equal(costIsChargeTotal('Amazon', null), false);
  assert.equal(costIsChargeTotal('Costco', 'https://www.amazon.com/your-orders/order-details?orderID=1'), false);
  const o = ord({ id: 1, platform: 'Amazon', cost: 54.3, costIsTotal: true });
  assert.deepEqual(expectedChargeCents(o), { min: 5430, max: 5430, exact: true });
});

test('rewards redemption: oldest first, the last order in part; less cashback than the credit is null', () => {
  assert.ok(REWARDS_REDEMPTION.test('MANUAL REWARDS REDEMPTION'));
  assert.ok(REWARDS_REDEMPTION.test('CASH BACK REDEMPTION'));
  assert.ok(!REWARDS_REDEMPTION.test('PAYMENT THANK YOU'));
  const units = [{ orderId: 2, cb: 300, date: '2027-02-02' }, { orderId: 1, cb: 500, date: '2027-02-01' }, { orderId: 3, cb: 400, date: '2027-02-03' }];
  assert.deepEqual(oldestFirstPartial(units, 650)?.map(u => [u.orderId, u.cb]), [[1, 500], [2, 150]]);
  assert.equal(oldestFirstPartial(units, 1300), null);
  assert.equal(oldestFirstPartial(units, 0), null);
});

test('posted copies: a posted row of a matched pending row is set aside, web noise ignored', () => {
  assert.ok(sameMerchant('AMAZON RETA* AB12 WWW.AMAZON.COM', 'AMAZON RETA* CD34'));
  const pend = [{ id: 1, accountId: 1, postedDate: '2027-03-01', amountCents: -5000, description: 'ACME STORE WWW.ACME.COM' }];
  const open = [
    { id: 2, accountId: 1, postedDate: '2027-03-03', amountCents: -5000, description: 'ACME STORE' },
    { id: 3, accountId: 1, postedDate: '2027-03-04', amountCents: -5000, description: 'ACME STORE' },
    { id: 4, accountId: 2, postedDate: '2027-03-02', amountCents: -5000, description: 'ACME STORE' },
  ];
  assert.deepEqual([...postedCopies(open, pend)], [[2, 1]]);
  assert.equal(postedCopies(open, []).size, 0);
});

test('a read receipt that is on no order is named on its one charge: same warehouse, total and day', () => {
  const r = { warehouse: '0999', day: '2027-03-04', totalCents: 17998, gifts: [{ name: 'UBER EATS', cents: 15998 }] };
  const row = tx({ id: 10, amountCents: -17998, postedDate: '2027-03-05' });
  const run = (rows: MatchTxn[], strayReceipts = [r]) => suggestAll(rows, acct, [], fours, new Set(), { strayReceipts });
  assert.deepEqual(run([row]).get(10), { kind: 'costco_receipt', day: '2027-03-04', gifts: r.gifts });
  assert.equal(run([row, { ...row, id: 11 }]).size, 0); // two charges fit one receipt
  assert.equal(run([row], [r, { ...r }]).size, 0); // two receipts fit one charge
  assert.equal(run([row], [{ ...r, warehouse: '0998' }]).size, 0);
  assert.equal(run([row], [{ ...r, day: '2027-03-06' }]).size, 0); // bought after it posted
});
