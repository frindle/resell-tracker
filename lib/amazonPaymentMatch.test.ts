// The certain-link matcher for Amazon Your Payments rows. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchAmazonCharges, unusedCharges, type ChargeIn, type BankIn } from './amazonPaymentMatch.ts';

const O1 = '111-0000000-0000001', O2 = '111-0000000-0000002';
const ch = (id: number, orderNumber: string, chargedAt: string, amountCents: number, cardLast4 = '1111', status = 'charged'): ChargeIn =>
  ({ id, orderNumber, chargedAt, amountCents, cardLast4, status });
const bk = (id: number, postedDate: string, cents: number, last4s: string[] = ['1111'], description = 'AMZN Mktp US*AB12C'): BankIn =>
  ({ id, postedDate, amountCents: cents, description, last4s });

test('a bank row from another merchant never links, whatever the amount, card and day', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 4000)], [bk(10, '2026-11-21', -4000, ['1111'], 'WALMART.COM 8009256278')]), []);
  assert.equal(matchAmazonCharges([ch(1, O1, '2026-11-20', 4000)], [bk(10, '2026-11-21', -4000, ['1111'], 'Amazon.com*ZZ1AB2CD3')]).length, 1);
});

test('a charge whose bank row is already linked is used up; the earliest of a pair goes first', () => {
  const charges = [ch(1, O1, '2026-11-20', 1000), ch(2, O1, '2026-11-22', 1000), ch(3, O1, '2026-11-20', 500), ch(4, O2, '2026-11-20', 1000)];
  assert.deepEqual(unusedCharges(charges, [{ orderNumber: O1, amountCents: 1000 }]).map(c => c.id).sort(), [2, 3, 4]);
  assert.deepEqual(unusedCharges(charges, [{ orderNumber: O1, amountCents: 1000 }, { orderNumber: O1, amountCents: 1000 }]).map(c => c.id).sort(), [3, 4]);
  assert.deepEqual(unusedCharges(charges, [{ orderNumber: O1, amountCents: 777 }]).length, 4);
  // A used-up charge cannot take a second, unrelated bank row of the same amount.
  const left = unusedCharges([ch(1, O1, '2026-11-20', 1000)], [{ orderNumber: O1, amountCents: 1000 }]);
  assert.deepEqual(matchAmazonCharges(left, [bk(10, '2026-11-22', -1000)]), []);
});

test('a split order: two charges and two bank rows each link to the order', () => {
  const links = matchAmazonCharges([ch(1, O1, '2026-11-20', 4000), ch(2, O1, '2026-11-21', 2550)], [bk(10, '2026-11-22', -4000), bk(11, '2026-11-23', -2550)]);
  assert.deepEqual(links, [{ chargeId: 1, txnId: 10, orderNumber: O1 }, { chargeId: 2, txnId: 11, orderNumber: O1 }]);
});

test('same-day posting and 3 days late both link', () => {
  assert.equal(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-20', -500)]).length, 1);
  assert.equal(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-23', -500)]).length, 1);
});

test('ambiguous: two orders with the same amount and one bank row link nothing', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 1000), ch(2, O2, '2026-11-20', 1000)], [bk(10, '2026-11-21', -1000)]), []);
});

test('ambiguous: one charge and two same-amount bank rows link nothing', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 1000)], [bk(10, '2026-11-21', -1000), bk(11, '2026-11-22', -1000)]), []);
});

test('ambiguous pair does not block an unrelated certain link', () => {
  const links = matchAmazonCharges(
    [ch(1, O1, '2026-11-20', 1000), ch(2, O2, '2026-11-20', 1000), ch(3, O1, '2026-11-20', 777)],
    [bk(10, '2026-11-21', -1000), bk(11, '2026-11-21', -1000), bk(12, '2026-11-21', -777)]);
  assert.deepEqual(links, [{ chargeId: 3, txnId: 12, orderNumber: O1 }]);
});

test('a refund row is never linked, nor is a bank credit', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 1500, '1111', 'refunded')], [bk(10, '2026-11-21', -1500)]), []);
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 1500)], [bk(10, '2026-11-21', 1500)]), []);
});

test('a bank row 1 day before the charge links; 2 days before or 4 days late does not', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-24', -500)]), []);
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-18', -500)]), []);
  assert.equal(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-19', -500)]).length, 1);
});

test('a card last-4 mismatch does not link; a bank account known by several last-4s does', () => {
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 500, '9999')], [bk(10, '2026-11-21', -500)]), []);
  assert.equal(matchAmazonCharges([ch(1, O1, '2026-11-20', 500, '2222')], [bk(10, '2026-11-21', -500, ['1111', '2222'])]).length, 1);
  assert.deepEqual(matchAmazonCharges([ch(1, O1, '2026-11-20', 500)], [bk(10, '2026-11-21', -500, [])]), []);
});

test('the same amount on two different cards is told apart by the card', () => {
  const links = matchAmazonCharges([ch(1, O1, '2026-11-20', 500, '1111'), ch(2, O2, '2026-11-20', 500, '2222')], [bk(10, '2026-11-21', -500, ['1111']), bk(11, '2026-11-21', -500, ['2222'])]);
  assert.deepEqual(links.map(l => [l.chargeId, l.txnId]), [[1, 10], [2, 11]]);
});
