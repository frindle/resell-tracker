// Learned card-to-account ties and their effect on the matchers. Invented ids, numbers and amounts only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { learnTies, effectiveTies, parseOverrides, withTies, accountLast4s, applyTieAction, linkCardOk, tieBlockShown, tiesUnder } from './cardTies.ts';
import { suggestCharges, type MatchAccount, type MatchOrder, type MatchTxn, type CardLastFours } from './match.ts';
import { matchAmazonCharges } from '../amazonPaymentMatch.ts';

const L = (cardId: number, accountId: number, n = 1) => Array.from({ length: n }, () => ({ cardId, accountId }));
const LT = (cardId: number, accountId: number, pairs: [number, number][]) => pairs.map(([txnId, refId]) => ({ cardId, accountId, txnId, refId })); // [bank row, order]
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

test('a tied account with no last4 and no card of its own still gets order-charge suggestions', () => {
  const bare: MatchAccount[] = [{ id: 8, last4: null, creditCardId: null }];
  const tied = withTies(fours, [{ cardId: 3, accountId: 8 }]);
  assert.deepEqual(suggestCharges([txn(8)], bare, [order], tied), [{ txnId: 10, candidates: [{ orderId: 1, exact: true }] }]);
  assert.deepEqual(suggestCharges([txn(8)], bare, [order], fours), []); // untied: still nothing
  assert.deepEqual(suggestCharges([txn(8)], bare, [order], withTies(fours, [{ cardId: 3, accountId: 6 }])), []); // tied to another account
});

test('a split bank row counts as one link toward the learning threshold', () => {
  const split = [{ cardId: 3, accountId: 6, txnId: 100 }, { cardId: 3, accountId: 6, txnId: 100 }];
  assert.deepEqual(learnTies(split, none), []);
  assert.deepEqual(learnTies([...split, { cardId: 3, accountId: 6, txnId: 101 }], none).map(t => t.links), [2]);
  // the same row on two different cards is one link for each
  const t = learnTies([{ cardId: 3, accountId: 6, txnId: 1 }, { cardId: 3, accountId: 6, txnId: 2 }, { cardId: 4, accountId: 6, txnId: 1 }, { cardId: 4, accountId: 6, txnId: 1 }, { cardId: 4, accountId: 6, txnId: 3 }], none);
  assert.deepEqual(t.map(x => [x.cardId, x.links]), [[3, 2], [4, 2]]); // card 4: rows 1 and 3 (a dedupe keyed by row alone would give it 1)
});

test('one order linked to two bank rows is not a pattern: two distinct orders and two distinct rows are needed', () => {
  assert.deepEqual(learnTies(LT(3, 6, [[1, 50], [2, 50]]), none), []); // one order, two rows
  assert.deepEqual(learnTies(LT(3, 6, [[1, 50], [1, 51]]), none), []); // one row (a split), two orders
  assert.deepEqual(learnTies(LT(3, 6, [[1, 50], [2, 51]]), none).map(x => x.links), [2]);
});

test('linkCardOk: same last 4 on another card record is the same physical card; otherwise still refused', () => {
  const four = new Set(['1111', '2222']);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1, last4: '1111' }, 3, [], four), true);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1, last4: '9999' }, 3, [], four), false);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1, last4: null }, 3, [], four), false); // no last 4: the old rule
  assert.equal(linkCardOk({ id: 6, creditCardId: 1 }, 3, [], four), false);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1, last4: '1111' }, 3, [], new Set()), false);
  assert.equal(linkCardOk({ id: 6, creditCardId: null, last4: null }, 3, [], four), true);
});

test('a removal persists: add then un-add leaves the learned tie removed', () => {
  const learned = learnTies(L(3, 6, 2), none);
  let o = applyTieAction({ remove: [], add: [] }, 'remove', 3);
  o = applyTieAction(o, 'add', 3, 7);
  assert.deepEqual(effectiveTies(learned, o, none).map(t => [t.cardId, t.accountId, t.source]), [[3, 7, 'manual']]);
  o = applyTieAction(o, 'unadd', 3);
  assert.deepEqual(effectiveTies(learned, o, none), []);
  o = applyTieAction(o, 'restore', 3);
  assert.deepEqual(effectiveTies(learned, o, none).map(t => t.accountId), [6]);
  assert.deepEqual(applyTieAction({ remove: [3], add: [] }, 'remove', 3).remove, [3]); // no duplicate
  assert.deepEqual(applyTieAction({ remove: [], add: [{ cardId: 3, accountId: 7 }] }, 'remove', 3), { remove: [3], add: [] });
});

test('a manual tie replaces a learned one for its card, and keeps its link count only on the same account', () => {
  const learned = learnTies(L(3, 6, 4), none);
  const same = effectiveTies(learned, { remove: [], add: [{ cardId: 3, accountId: 6 }] }, none);
  assert.deepEqual(same, [{ cardId: 3, accountId: 6, links: 4, source: 'manual' }]);
  const other = effectiveTies(learned, { remove: [], add: [{ cardId: 3, accountId: 7 }] }, none);
  assert.deepEqual(other, [{ cardId: 3, accountId: 7, links: 0, source: 'manual' }]);
});

test('effective ties are ordered by card id whatever the order of learned and manual ones', () => {
  const learned = learnTies([...L(30, 6, 2), ...L(10, 6, 2)], none);
  const eff = effectiveTies(learned, { remove: [], add: [{ cardId: 20, accountId: 6 }, { cardId: 5, accountId: 6 }, { cardId: 40, accountId: 6 }] }, none);
  assert.deepEqual(eff.map(t => t.cardId), [5, 10, 20, 30, 40]);
});

test('a manual link on a tied card is allowed; on another card of a card-bearing account it is not', () => {
  const ties = [{ cardId: 3, accountId: 6 }];
  assert.equal(linkCardOk({ id: 6, creditCardId: 1 }, 3, ties), true);
  assert.equal(linkCardOk({ id: 7, creditCardId: 2 }, 3, ties), false);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1 }, 4, ties), false);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1 }, 1, []), true);
  assert.equal(linkCardOk({ id: 6, creditCardId: null }, 4, []), true);
  assert.equal(linkCardOk({ id: 6, creditCardId: 1 }, null, []), true);
});

test('a removed tie on a bare account still shows under that account, and is offered for restore there only', () => {
  const v = { ties: [], removed: [{ cardId: 3, accountId: 8 }] };
  assert.equal(tieBlockShown({ id: 8, creditCardId: null, last4: null }, v), true); // no card, no last 4: shown for the restore
  assert.equal(tieBlockShown({ id: 9, creditCardId: null, last4: null }, v), false);
  const cards = [{ id: 3 }, { id: 4 }];
  assert.deepEqual(tiesUnder(8, v, cards, none).restorable, [3]);
  assert.deepEqual(tiesUnder(6, v, cards, none).restorable, []); // learned on account 8, not offered under 6
  const retied = { ties: [{ cardId: 3, accountId: 6, links: 0, source: 'manual' as const }], removed: v.removed };
  assert.deepEqual(tiesUnder(8, retied, cards, none).restorable, []); // tied by hand elsewhere: nothing to restore
  assert.deepEqual(tiesUnder(6, retied, cards, new Set([4])), { mine: retied.ties, addable: [], restorable: [] });
});
