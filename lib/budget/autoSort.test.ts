import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoSortPicks } from './autoSort.ts';

const it = (txnId: number, accountId: number, accountKind: string, date: string, cents: number, desc: string) => ({ txnId, accountId, accountKind, date, cents, desc });
const byId = (p: { txnId: number; target: string }[]) => Object.fromEntries(p.map(x => [x.txnId, x.target]));

test('a card payment pair goes to card_payments, the card purchases stay', () => {
  const picks = autoSortPicks({ items: [
    it(1, 1, 'bank', '2026-12-03', -50000, 'ACH PAYMENT ACME CARD'), it(2, 2, 'credit', '2026-12-04', 50000, 'PAYMENT THANK YOU'),
    it(3, 2, 'credit', '2026-12-05', -30000, 'ACME CAFE'), it(4, 2, 'credit', '2026-12-06', -20000, 'ACME CAFE'),
  ] });
  assert.deepEqual(byId(picks), { 1: 'card_payments', 2: 'card_payments' });
});
test('a pair with no payment words is a plain transfer', () => {
  assert.deepEqual(byId(autoSortPicks({ items: [it(1, 1, 'bank', '2026-01-03', -7000, 'MOVE TO SAVINGS'), it(2, 2, 'bank', '2026-01-03', 7000, 'MOVE FROM CHECKING')] })), { 1: 'transfers', 2: 'transfers' });
});
test('a lone debit is never picked; a lone card credit that says payment is', () => {
  assert.equal(autoSortPicks({ items: [it(1, 1, 'bank', '2026-01-03', -8000, 'ACH PAYMENT ACME UTILITY')] }).length, 0);
  assert.deepEqual(autoSortPicks({ items: [it(2, 2, 'credit', '2026-01-03', 8000, 'PAYMENT THANK YOU')] }), [{ txnId: 2, target: 'card_payments' }]);
  assert.equal(autoSortPicks({ items: [it(3, 2, 'credit', '2026-01-03', 800, 'ACME STORE REFUND')] }).length, 0);
});
test('every txn appears once', () => {
  const p = autoSortPicks({ items: [it(1, 1, 'bank', '2026-01-03', -100, 'X'), it(2, 2, 'credit', '2026-01-03', 100, 'PAYMENT THANK YOU')] });
  assert.equal(new Set(p.map(x => x.txnId)).size, p.length);
});
test('a row Books has not placed: equal amounts alone are no transfer, a payment on a card is', () => {
  const open = (x: ReturnType<typeof it>, paysCard = false) => ({ ...x, open: true, paysCard });
  const picks = autoSortPicks({ items: [
    open(it(1, 1, 'bank', '2026-12-03', -8500, 'ACME SHOP')), open(it(2, 2, 'bank', '2026-12-03', 8500, 'PAY A FRIEND SAM')),
    open(it(3, 1, 'bank', '2026-12-04', -50000, 'ACH ACME BANK'), true), open(it(4, 3, 'credit', '2026-12-04', 50000, 'ONLINE PAYMENT CONF#ab1')),
    open(it(5, 3, 'credit', '2026-12-05', 2000, 'ACME SHOP REFUND')),
  ] });
  assert.deepEqual(byId(picks), { 3: 'card_payments', 4: 'card_payments' });
});
