import test from 'node:test';
import assert from 'node:assert/strict';
import { planPayout, requestFields, pickPayTo, confirmNewPayment, parseMode, parseMax, ACH_PAYMENT_TYPE, type PlanInput } from './bgPayout.ts';

const NOW = Date.UTC(2026, 0, 20, 12, 0, 0);
const old = { payment_id: 'p1', amount: '50.00', created_dt: '01-10-2026, 09:00:00', pay_to: 'Test Buyer' };
const base: PlanInput = {
  mode: 'on', balance: 123.45, achMinimum: 100, accounts: [{ key: 'acct_test_1', default: true }],
  payments: [old], now: NOW, maxCap: 10000,
};
const skip = (i: Partial<PlanInput>) => {
  const p = planPayout({ ...base, ...i });
  return p.action === 'skip' ? p.reason : `request:${p.amount}`;
};

test('requests the floored balance as a 2-decimal string', () => {
  const p = planPayout({ ...base, balance: 123.459 });
  assert.equal(p.action, 'request');
  if (p.action === 'request') { assert.equal(p.amount, '123.45'); assert.equal(p.achAccount, 'acct_test_1'); assert.equal(p.payTo, 'Test Buyer'); }
});
test('99.99 is below the threshold', () => assert.equal(skip({ balance: 99.99 }), 'below-threshold'));
test('exactly at the threshold requests', () => assert.equal(skip({ balance: 100 }), 'request:100.00'));
test('a 150 minimum beats 100', () => {
  assert.equal(skip({ balance: 149.99, achMinimum: 150 }), 'below-threshold');
  assert.equal(skip({ balance: 150, achMinimum: 150 }), 'request:150.00');
});
test('a minimum under 100 never lowers the threshold', () => assert.equal(skip({ balance: 99.5, achMinimum: 25 }), 'below-threshold'));
test('missing or non-numeric minimum skips', () => {
  assert.equal(skip({ achMinimum: undefined }), 'no-minimum');
  assert.equal(skip({ achMinimum: 'abc' }), 'no-minimum');
  assert.equal(skip({ achMinimum: null }), 'no-minimum');
});
test('a payment in the last 24 hours skips, whatever its type', () => {
  const recent = { payment_id: 'p2', type: 'E-CHECK', status: 'VOIDED', created_dt: '01-19-2026, 13:00:00' };
  assert.equal(skip({ payments: [old, recent] }), 'already-today');
  const older = { payment_id: 'p3', created_dt: '01-18-2026, 23:00:00', pay_to: 'Test Buyer' };
  assert.equal(skip({ payments: [older] }), 'request:123.45');
});
test('a recent CLAIM payment alone does not block a request; a recent payout still does', () => {
  const claim = { payment_id: 'p7', type: 'CLAIM', status: 'PAID', created_dt: '01-20-2026, 08:00:00' };
  assert.equal(skip({ payments: [old, claim] }), 'request:123.45');
  assert.equal(skip({ payments: [old, { ...claim, type: 'claim' }] }), 'request:123.45');
  const openClaim = { payment_id: 'p8', type: 'CLAIM', status: 'REQUESTED', created_dt: 'soon' };
  assert.equal(skip({ payments: [old, openClaim] }), 'request:123.45');
  const payout = { payment_id: 'p9', type: 'ACH', status: 'REQUESTED', created_dt: '01-20-2026, 08:00:00' };
  assert.equal(skip({ payments: [old, claim, payout] }), 'already-today');
});
test('the recent check has timezone slack: 30 hours ago still skips', () => {
  const p = { payment_id: 'p4', created_dt: '01-19-2026, 06:00:00', pay_to: 'Test Buyer' };
  assert.equal(skip({ payments: [p] }), 'already-today');
});
test('an open request with an unreadable date skips; a paid one does not', () => {
  assert.equal(skip({ payments: [old, { payment_id: 'p5', status: 'REQUESTED', created_dt: 'soon' }] }), 'already-today');
  assert.equal(skip({ payments: [old, { payment_id: 'p6', status: 'PAID', created_dt: '' }] }), 'request:123.45');
});
test('over the cap skips', () => {
  assert.equal(skip({ balance: 500, maxCap: 400 }), 'over-cap');
  assert.equal(skip({ balance: 400, maxCap: 400 }), 'request:400.00');
});
test('bad balances skip', () => {
  for (const b of [0, -5, NaN, Infinity, 'x', null, undefined]) assert.equal(skip({ balance: b }), 'bad-balance');
});
test('accounts: default among several, single, none, several without default', () => {
  const two = [{ key: 'acct_test_1', default: false }, { key: 'acct_test_2', default: true }];
  const p = planPayout({ ...base, accounts: two });
  assert.equal(p.action === 'request' && p.achAccount, 'acct_test_2');
  const single = planPayout({ ...base, accounts: [{ key: 'acct_test_1', default: false }] });
  assert.equal(single.action === 'request' && single.achAccount, 'acct_test_1');
  assert.equal(skip({ accounts: [] }), 'no-ach-account');
  assert.equal(skip({ accounts: [{ key: 'acct_test_1', default: false }, { key: 'acct_test_2', default: false }] }), 'no-default-ach');
});
test('no pay_to skips', () => assert.equal(skip({ payments: [{ payment_id: 'p1', created_dt: '01-10-2026, 09:00:00' }] }), 'no-pay-to'));
test('pay_to comes from the most recent payment that has one', () => {
  assert.equal(pickPayTo([
    { created_dt: '01-01-2026, 09:00:00', pay_to: 'Old Name' },
    { created_dt: '01-05-2026, 09:00:00', pay_to: 'Test Buyer' },
    { created_dt: '01-09-2026, 09:00:00' },
  ]), 'Test Buyer');
});
test('off mode never plans a request', () => assert.equal(skip({ mode: 'off' }), 'off'));
test('shadow mode plans like on (the run just does not post)', () => assert.equal(skip({ mode: 'shadow' }), 'request:123.45'));
test('the request body is ACH only', () => {
  const p = planPayout(base);
  assert.equal(p.action, 'request');
  if (p.action !== 'request') return;
  const f = requestFields(p);
  assert.equal(f.payment_type, 'ACH');
  assert.equal(ACH_PAYMENT_TYPE, 'ACH');
  assert.deepEqual(f, { amount: '123.45', payment_type: 'ACH', pay_to: 'Test Buyer', memo: 'Auto request', ach_account: 'acct_test_1' });
});
test('confirm needs a new payment with the amount', () => {
  const before = [{ payment_id: 'p1', amount: '50.00' }];
  assert.equal(confirmNewPayment(before, [...before, { payment_id: 'p9', amount: '123.45' }], 12345), true);
  assert.equal(confirmNewPayment(before, [...before, { payment_id: 'p9', amount: '10.00' }], 12345), false);
  assert.equal(confirmNewPayment(before, before, 5000), false);
});
test('env parsing', () => {
  assert.equal(parseMode(undefined), 'off'); assert.equal(parseMode(''), 'off'); assert.equal(parseMode('yes'), 'off');
  assert.equal(parseMode('ON'), 'on'); assert.equal(parseMode('shadow'), 'shadow');
  assert.equal(parseMax(undefined), 10000); assert.equal(parseMax('abc'), 10000); assert.equal(parseMax('-3'), 10000); assert.equal(parseMax('250'), 250);
});
