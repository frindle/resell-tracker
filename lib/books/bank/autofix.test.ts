// Pure tests for the auto-fixes in autofix.ts and the match.ts pieces they use. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedSwap, nearNumberPick, rewardsAutoPick, transferAutoPicks, precedentPlan, normDesc, type SwapInput, type PrecedentRow } from './autofix.ts';
import { uniqueTransferPairs, suggestTransfers, ruleMatches, type MatchTxn, type MatchOrder, type MatchAccount, type MatchRuleIn, type Suggestion } from '../match.ts';

let nid = 500;
const tx = (o: Partial<MatchTxn> & { amountCents: number; postedDate: string }): MatchTxn => ({ id: nid++, accountId: 1, description: 'ACME STORE', matchStatus: 'unmatched', ...o });
const ord = (o: Partial<MatchOrder> & { id: number }): MatchOrder => ({
  platform: 'Acme', orderNumber: null, orderDate: '2027-02-01', cardId: 7, cost: 100, shippingCost: 0, insuranceCost: 0, taxAmount: 0, subtotalAmount: 100, cancelled: false, ...o,
});
const accounts: MatchAccount[] = [{ id: 1, last4: '1111', creditCardId: 7 }, { id: 2, last4: '2222', creditCardId: null }, { id: 3, last4: '3333', creditCardId: null }];

// ---- named-order swap ----
const A = ord({ id: 1, orderNumber: '2000111122223333', linkedCents: 10000 });
const B = ord({ id: 2, orderNumber: '2000999988887777' });
function swapInput(over: Partial<SwapInput> = {}, xDesc = 'ACME MASKED 0042'): SwapInput {
  const t = tx({ id: 10, amountCents: -10000, postedDate: '2027-02-04', description: 'ACME 2000111122223333' });
  const x = { ...tx({ id: 11, amountCents: -10000, postedDate: '2027-02-03', description: xDesc, matchStatus: 'matched' }), pending: false, creditCardId: 7 };
  return {
    t, sg: { kind: 'named_order', orderId: 1, number: '2000111122223333', fitOrderId: 2, linked: true },
    holders: [{ row: x, links: [{ kind: 'order_charge', refId: 1, amountCents: 10000, matchedBy: 'auto:amount' }] }], orders: [A, B], noRule: new Set(), ...over,
  };
}
test('named swap: X moves to B, T to A', () => {
  assert.deepEqual(namedSwap(swapInput()), { xId: 11, tId: 10, aId: 1, bId: 2 });
});
test('named swap: refused when X names an order, B is ambiguous, B is on another card, X has several links', () => {
  assert.equal(namedSwap(swapInput({}, 'ACME 2000999988887777')), null);
  assert.equal(namedSwap(swapInput({ orders: [A, B, ord({ id: 3, orderNumber: '2000555566667777' })] })), null);
  assert.equal(namedSwap(swapInput({ orders: [A, ord({ ...B, cardId: 8 })] })), null);
  const i = swapInput();
  i.holders[0].links.push({ kind: 'personal', refId: 0, amountCents: 5 });
  assert.equal(namedSwap(i), null);
});
test('named swap: refused for a pending X, a user-undone row, a different amount, or B outside the window', () => {
  const p = swapInput(); p.holders[0].row.pending = true;
  assert.equal(namedSwap(p), null);
  assert.equal(namedSwap(swapInput({ noRule: new Set([10]) })), null);
  const d = swapInput(); d.t.amountCents = -9000;
  assert.equal(namedSwap(d), null);
  assert.equal(namedSwap(swapInput({ orders: [A, ord({ ...B, orderDate: '2027-01-01' })] })), null);
});

test('named swap: a link a person or a rule made is never moved', () => {
  for (const by of ['user', 'rule:3', undefined]) {
    const i = swapInput();
    i.holders[0].links[0].matchedBy = by;
    assert.equal(namedSwap(i), null);
  }
});

// ---- near order number ----
const NB = ord({ id: 2, orderNumber: '2000111122223333' });
const nearT = (over: Partial<MatchTxn> = {}) => tx({ id: 20, amountCents: -10000, postedDate: '2027-02-03', description: 'ACME 2000111122223399', ...over });
const nearSg = (number = '2000111122223399'): Extract<Suggestion, { kind: 'named_order' }> => ({ kind: 'named_order', orderId: null, number, fitOrderId: 2 });
const near = (t: MatchTxn, sg: Extract<Suggestion, { kind: 'named_order' }>, orders: MatchOrder[], more: MatchTxn[] = [], sug = new Map<number, Suggestion>()) =>
  nearNumberPick({ t, sg, orders, accounts, noRule: new Set(), txns: [t, ...more], sug });
test('near number: links when the last two digits differ', () => {
  assert.equal(near(nearT(), nearSg(), [NB]), 2);
});
test('near number: refuses a 12-digit prefix share, another card, a rival row, or a second order that fits', () => {
  assert.equal(near(nearT({ description: 'ACME 2000111122220000' }), nearSg('2000111122220000'), [NB]), null);
  assert.equal(near(nearT({ accountId: 2 }), nearSg(), [NB]), null);
  assert.equal(near(nearT(), nearSg(), [NB], [tx({ amountCents: -10000, postedDate: '2027-02-04', description: 'ACME' })]), null);
  assert.equal(near(nearT(), nearSg(), [NB], [tx({ id: 30, amountCents: -50, postedDate: '2027-02-04' })], new Map([[30, { kind: 'order', orderIds: [2] } as Suggestion]])), null);
});

// ---- rewards ----
const cb = (n: number): Suggestion => ({ kind: 'cashback', portal: false, options: Array.from({ length: n }, (_, i) => ({ units: [{ orderId: i + 1, cb: 1, ax: 0, portal: 0, cents: 1 }], aggregate: false })) });
test('rewards: one option on a redemption auto-picks; two options or another description do not', () => {
  assert.ok(rewardsAutoPick(cb(1), 'MANUAL REWARDS REDEMPTION'));
  assert.equal(rewardsAutoPick(cb(2), 'MANUAL REWARDS REDEMPTION'), null);
  assert.equal(rewardsAutoPick(cb(1), 'ACME CREDIT'), null);
});

// ---- user rules ----
test('rule: a pattern with a space matches the descriptor without one, and the other way', () => {
  const r: MatchRuleIn = { id: 1, bankAccountId: null, pattern: 'Eigen Labs', isRegex: false, sign: 'any', minCents: null, maxCents: null, action: 'personal', enabled: true };
  assert.equal(ruleMatches(r, { accountId: 1, amountCents: -100, description: 'EIGENLABS PAYMENT' }), true);
  assert.equal(ruleMatches({ ...r, pattern: 'EigenLabs' }, { accountId: 1, amountCents: -100, description: 'Eigen  Labs inc' }), true);
  assert.equal(ruleMatches(r, { accountId: 1, amountCents: -100, description: 'OTHER' }), false);
});

// ---- transfers ----
test('transfers: unique pair is reported; two candidates are not', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01' }), c = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02' });
  assert.deepEqual(uniqueTransferPairs([d, c], accounts).map(p => [p.aId, p.bId]), [[1, 2]]);
  const c2 = tx({ id: 3, accountId: 3, amountCents: 5000, postedDate: '2027-02-03' });
  assert.equal(suggestTransfers([d, c, c2], accounts).length, 1);
  assert.deepEqual(uniqueTransferPairs([d, c, c2], accounts), []);
});
test('transfers: auto when a description names the other account or the user did the same before; otherwise only suggested', () => {
  const mk = (dd: string, cd: string) => {
    const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01', description: dd }), c = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02', description: cd });
    return { txns: [d, c], pairs: uniqueTransferPairs([d, c], accounts) };
  };
  let m = mk('TRANSFER TO 3333', 'DEPOSIT');
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [], new Set()).length, 1);
  m = mk('ONLINE XFER 91', 'DEPOSIT 7');
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [], new Set()).length, 0);
  const past = [{ debitAccountId: 2, creditAccountId: 3, debitDesc: 'ONLINE XFER 12', creditDesc: 'other' }];
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, past, new Set()).length, 1);
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [{ ...past[0], debitAccountId: 3 }], new Set()).length, 0);
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, past, new Set([1])).length, 0);
});

// ---- Personal by precedent ----
test('normDesc', () => assert.equal(normDesc('ACME #4412 -- New York'), 'acme new york'));
const hist = (id: number, by: string, over: Partial<PrecedentRow> = {}): PrecedentRow => ({ id, accountId: 1, amountCents: -700, description: `CAFE LUNA #${id}`, matchStatus: 'matched', links: [{ kind: 'personal', refId: 0, amountCents: 700, matchedBy: by }], ...over });
const row = (over: Partial<MatchTxn> = {}) => tx({ id: 900, amountCents: -750, postedDate: '2027-02-05', description: 'CAFE LUNA #77', ...over });
test('precedent: two user personals link, one suggests, none does nothing', () => {
  assert.deepEqual(precedentPlan([row()], [hist(1, 'user'), hist(2, 'user')], []).auto, [900]);
  const one = precedentPlan([row()], [hist(1, 'user')], []);
  assert.deepEqual([one.auto, [...one.suggest]], [[], [[900, 1]]]);
  const none = precedentPlan([row()], [], []);
  assert.deepEqual([none.auto, [...none.suggest]], [[], []]);
});
test('precedent: a conflicting link, an ignored row, a long number, few letters or a known shop block it; auto links do not count', () => {
  const h = [hist(1, 'user'), hist(2, 'user')];
  const conflict = hist(3, 'user', { links: [{ kind: 'transfer', refId: 9, amountCents: 700, matchedBy: 'user' }] });
  assert.equal(precedentPlan([row()], [...h, conflict], []).auto.length, 0);
  assert.equal(precedentPlan([row()], [...h, hist(4, 'user', { matchStatus: 'ignored', links: [{ kind: 'ignore', refId: 0, amountCents: 700 }] })], []).auto.length, 0);
  assert.equal(precedentPlan([row({ description: 'CAFE LUNA 12345678' })], [hist(1, 'user', { description: 'CAFE LUNA 12345678' }), hist(2, 'user', { description: 'CAFE LUNA 12345679' })], []).auto.length, 0);
  assert.equal(precedentPlan([row({ description: 'AB 12' })], [hist(1, 'user', { description: 'AB 1' }), hist(2, 'user', { description: 'AB 2' })], []).auto.length, 0);
  assert.equal(precedentPlan([row()], h, ['Cafe Luna']).auto.length, 0);
  const p = precedentPlan([row()], [hist(1, 'auto:precedent'), hist(2, 'auto:precedent'), hist(3, 'rule:4')], []);
  assert.deepEqual([p.auto, [...p.suggest]], [[], []]);
  assert.equal(precedentPlan([row({ accountId: 2 })], h, []).auto.length, 0);
});
test('precedent: the amount must be near the precedent rows (10% or $5, whichever is more)', () => {
  const h = [hist(1, 'user'), hist(2, 'user')]; // both -700
  assert.deepEqual(precedentPlan([row({ amountCents: -1200 })], h, []).auto, [900]);          // 500 away: inside $5
  assert.equal(precedentPlan([row({ amountCents: -1250 })], h, []).auto.length, 0);           // 550 away
  assert.equal(precedentPlan([row({ amountCents: -1250 })], h, []).suggest.size, 0);
  const big = [hist(1, 'user', { amountCents: -20000 }), hist(2, 'user', { amountCents: -20000 })];
  assert.deepEqual(precedentPlan([row({ amountCents: -21900 })], big, []).auto, [900]);       // 1900 away: inside 10%
  assert.equal(precedentPlan([row({ amountCents: -23000 })], big, []).auto.length, 0);        // 3000 away: more than 10%
});
