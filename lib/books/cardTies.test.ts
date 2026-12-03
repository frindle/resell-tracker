// Learned card-to-account ties and their effect on the matchers. Invented ids, numbers and amounts only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { learnTies, effectiveTies, parseOverrides, withTies, accountLast4s } from './cardTies.ts';
import { suggestCharges, type MatchAccount, type MatchOrder, type MatchTxn, type CardLastFours } from './match.ts';
import { matchAmazonCharges } from '../amazonPaymentMatch.ts';

const L = (cardId: number, accountId: number, n = 1) => Array.from({ length: n }, () => ({ cardId, accountId }));
const none = new Set<number>();

test('two confirmed links onto one account tie a card that has no account of its own', () => {
  assert.deepEqual(learnTies(L(3, 6, 2), none), [{ cardId: 3, accountId: 6, links: 2, source: 'learned' }]);
});

test('one link is not enough; links on two accounts or a card with its own account are never tied', () => {
  assert.deepEqual(learnTies(L(3, 6, 1), none), []);
  assert.deepEqual(learnTies([...L(3, 6, 3), ...L(3, 9, 1)], none), []);
  assert.deepEqual(learnTies(L(3, 6, 5), new Set([3])), []);
});

test('several cards onto one account; output is ordered by card id', () => {
  assert.deepEqual(learnTies([...L(20, 6, 2), ...L(4, 6, 3)], none).map(t => [t.cardId, t.accountId, t.links]), [[4, 6, 3], [20, 6, 2]]);
});

test('overrides: remove hides a learned tie, add makes one by hand, a card with its own account stays untied', () => {
  const learned = learnTies([...L(3, 6, 2), ...L(4, 6, 2)], none);
  const eff = effectiveTies(learned, { remove: [3], add: [{ cardId: 5, accountId: 6 }, { cardId: 9, accountId: 6 }] }, new Set([9]));
  assert.deepEqual(eff.map(t => [t.cardId, t.accountId, t.source]), [[4, 6, 'learned'], [5, 6, 'manual']]);
  assert.deepEqual(parseOverrides('not json'), { remove: [], add: [] });
  assert.deepEqual(parseOverrides('{"remove":[1,"x"],"add":[{"cardId":2,"accountId":3},{"cardId":"a"}]}'), { remove: [1], add: [{ cardId: 2, accountId: 3 }] });
});

const accounts: MatchAccount[] = [{ id: 6, last4: null, creditCardId: 1 }, { id: 7, last4: null, creditCardId: 2 }];
const fours: CardLastFours = new Map([[1, new Set(['1111'])], [2, new Set(['2222'])], [3, new Set(['3333'])]]);
const order: MatchOrder = {
  id: 1, platform: 'Acme', orderNumber: null, orderDate: '2027-02-01', cardId: 3, cost: 40, shippingCost: 0, insuranceCost: 0,
  taxAmount: 0, subtotalAmount: 40, cancelled: false,
};
const txn = (accountId: number): MatchTxn => ({ id: 10, accountId, postedDate: '2027-02-02', amountCents: -4000, description: 'ACME STORE', matchStatus: 'unmatched' });

test('order charges: without a tie nothing fits; with it the tied account fits and others still do not', () => {
  assert.deepEqual(suggestCharges([txn(6)], accounts, [order], fours), []);
  const tied = withTies(fours, [{ cardId: 3, accountId: 6 }]);
  assert.deepEqual(suggestCharges([txn(6)], accounts, [order], tied), [{ txnId: 10, candidates: [{ orderId: 1, exact: true }] }]);
  assert.deepEqual(suggestCharges([txn(7)], accounts, [order], tied), []);
  assert.equal(fours.get(3)!.size, 1); // the input map is not changed
});

test('amazon payments: a row carrying the tied card number fits the tied account only', () => {
  const ties = [{ cardId: 3, accountId: 6 }];
  const charge = { id: 1, orderNumber: '111-0000000-0000001', chargedAt: '2027-02-01', amountCents: 4000, cardLast4: '3333', status: 'charged' };
  const bank = (accountId: number) => ({ id: 10, postedDate: '2027-02-02', amountCents: -4000, description: 'AMAZON MKTPLACE PMTS', last4s: accountLast4s(accounts.find(a => a.id === accountId)!, fours, ties) });
  assert.deepEqual(accountLast4s(accounts[0], fours, ties).sort(), ['1111', '3333']);
  assert.equal(matchAmazonCharges([charge], [bank(6)]).length, 1);
  assert.equal(matchAmazonCharges([charge], [bank(7)]).length, 0);
  assert.equal(matchAmazonCharges([charge], [{ ...bank(6), last4s: accountLast4s(accounts[0], fours, []) }]).length, 0);
});
