// Pure tests for P3: split / part-paid / refund / pair matching, bank-row postings, tax fill, reconcile and its gate inputs.
// Made-up data only. The DB-backed parts (migration copy, link sums, lock gate) are in bank/bank.db.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  suggestSplits, suggestCharges, suggestRefunds, suggestPairs, suggestAll, inChargeWindow, orderCovered, remainingChargeCents,
  orderNumberHit, orderNumberAutoPicks,
  suggestCashbackCredits, suggestPortalCashback, inCashbackWindow, exactSubsets, matchRules, ruleMatches, type MatchRuleIn, type MatchRecv,
  type MatchTxn, type MatchOrder, type MatchAccount, type MatchReturn, type CardLastFours,
} from './match.ts';
import { desiredBankEntries, mergeSameKey, cashbackNote, parseCashbackNote, type BankAcctForBooks } from './bankPostings.ts';
import { reconcileMonth, statementAtMonthEnd, recOk } from './bankReconcile.ts';
import { MemoryStore } from './memoryStore.ts';
import { applyDesired, reconcileOrders } from './reconcile.ts';
import { type OrderForBooks, taxFillCents, chargeDifference } from './orderPostings.ts';
import { assertBalanced } from './ledger.ts';

const U = 1;
const GO = '2027-01-01';
const NOW = new Date('2027-03-20T20:00:00Z');

const acct: MatchAccount[] = [{ id: 1, last4: null, creditCardId: 7 }, { id: 2, last4: null, creditCardId: 8 }, { id: 3, last4: null, creditCardId: null }];
const fours: CardLastFours = new Map();
let nid = 100;
const tx = (o: Partial<MatchTxn> & { amountCents: number; postedDate: string }): MatchTxn =>
  ({ id: nid++, accountId: 1, description: 'ACME STORE', matchStatus: 'unmatched', ...o });
const ord = (o: Partial<MatchOrder> & { id: number }): MatchOrder => ({
  platform: 'Acme', orderNumber: null, orderDate: '2027-02-01', cardId: 7, cost: 100, shippingCost: 0, insuranceCost: 0,
  taxAmount: 0, subtotalAmount: 100, cancelled: false, ...o,
});

// ---- splits ----
test('split: two and three charges adding up to one order are suggested', () => {
  const o = ord({ id: 1 });
  const two = [tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -6000, postedDate: '2027-02-08' })];
  assert.deepEqual(suggestSplits(two, acct, [o], fours), [{ orderId: 1, subsets: [[1, 2]] }]);
  const three = [tx({ id: 1, amountCents: -2500, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -2500, postedDate: '2027-02-05' }), tx({ id: 3, amountCents: -5000, postedDate: '2027-02-08' })];
  assert.deepEqual(suggestSplits(three, acct, [o], fours), [{ orderId: 1, subsets: [[1, 2, 3]] }]);
});

test('split: near misses (sum off, over 7 days, other card) suggest nothing', () => {
  const o = ord({ id: 1 });
  assert.deepEqual(suggestSplits([tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -5900, postedDate: '2027-02-09' })], acct, [o], fours), []);
  assert.deepEqual(suggestSplits([tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -6000, postedDate: '2027-02-09' })], acct, [o], fours), []);
  assert.deepEqual(suggestSplits([tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, accountId: 2, amountCents: -6000, postedDate: '2027-02-09' })], acct, [o], fours), []);
});

test('split: nine candidate charges are not searched, eight are', () => {
  const o = ord({ id: 1, subtotalAmount: 90, cost: 90 });
  const mk = (n: number) => Array.from({ length: n }, (_, i) => tx({ id: i + 1, amountCents: -(9000 / n), postedDate: '2027-02-03' }));
  assert.equal(suggestSplits(mk(9), acct, [o], fours).length, 0);
  const o8 = ord({ id: 1, subtotalAmount: 80, cost: 80 });
  assert.equal(suggestSplits(mk(8).map(t => ({ ...t, amountCents: -1000 })), acct, [o8], fours).length, 1);
});

test('split: two subsets that both fit are both reported (the user picks)', () => {
  const o = ord({ id: 1 });
  const t = [
    tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -6000, postedDate: '2027-02-03' }),
    tx({ id: 3, amountCents: -3000, postedDate: '2027-02-04' }), tx({ id: 4, amountCents: -7000, postedDate: '2027-02-05' }),
  ];
  const r = suggestSplits(t, acct, [o], fours);
  assert.deepEqual(r[0].subsets, [[1, 2], [3, 4]]);
  const all = suggestAll(t, acct, [o], fours);
  assert.equal(all.get(1)?.kind, 'split');
  assert.equal((all.get(1) as { subsets: number[][] }).subsets.length, 2);
});

test("split: only the order's retailer's charges; more than 3 combinations that fit is no suggestion", () => {
  const o = ord({ id: 1, taxAmount: null, subtotalAmount: null, cost: 100 }); // tax unknown: 100.00 to 111.50
  const t = [
    tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02' }), tx({ id: 2, amountCents: -6000, postedDate: '2027-02-03' }),
    tx({ id: 3, amountCents: -129, postedDate: '2027-02-03', description: 'MARKET@WORK 2065550100' }),
  ];
  assert.deepEqual(suggestSplits(t, acct, [o], fours), [{ orderId: 1, subsets: [[1, 2]] }]);
  const many = [4000, 6000, 500, 600, 700].map((c, i) => tx({ id: i + 1, amountCents: -c, postedDate: '2027-02-03' }));
  assert.deepEqual(suggestSplits(many, acct, [o], fours), []);
  const sams = ord({ id: 2, platform: "Sam's Club" });
  const st = [tx({ id: 1, amountCents: -4000, postedDate: '2027-02-02', description: 'SAMSCLUB #4708' }), tx({ id: 2, amountCents: -6000, postedDate: '2027-02-03', description: 'SAMSCLUB #4708' })];
  assert.deepEqual(suggestSplits(st, acct, [sams], fours), [{ orderId: 2, subsets: [[1, 2]] }]);
});

// ---- charge window ----
test('charge window: 0-7 days after the order date, whatever the description says', () => {
  const o = ord({ id: 1, orderDate: '2027-02-01', orderNumber: '112-3456789-0001' });
  assert.equal(inChargeWindow(o, { postedDate: '2027-02-01' }), true); // same day
  assert.equal(inChargeWindow(o, { postedDate: '2027-02-08' }), true); // day 7
  assert.equal(inChargeWindow(o, { postedDate: '2027-02-09' }), false); // day 8
  assert.equal(inChargeWindow(o, { postedDate: '2027-01-31' }), false); // before the order
  const late = tx({ id: 1, amountCents: -10000, postedDate: '2027-03-09', description: 'ACME 112-3456789-0001' });
  assert.deepEqual(suggestCharges([late], acct, [o], fours), []); // an order number does not widen it
});

// ---- orders paid in parts ----
test('part-paid order: only what is left is offered, and a paid-up order is offered nothing', () => {
  const o = ord({ id: 1, cost: 100, subtotalAmount: 100, taxAmount: 0 });
  assert.deepEqual(remainingChargeCents({ ...o, linkedCents: 4000 }), { min: 6000, max: 6000, exact: true });
  assert.equal(orderCovered({ ...o, linkedCents: 9999 }), false);
  assert.equal(orderCovered({ ...o, linkedCents: 10000 }), true);
  const rest = tx({ id: 1, amountCents: -6000, postedDate: '2027-02-05' });
  assert.deepEqual(suggestCharges([rest], acct, [{ ...o, linkedCents: 4000 }], fours), [{ txnId: 1, candidates: [{ orderId: 1, exact: true }] }]);
  assert.deepEqual(suggestCharges([{ ...rest, amountCents: -10000 }], acct, [{ ...o, linkedCents: 4000 }], fours), []); // the full amount no longer fits
  assert.deepEqual(suggestCharges([rest], acct, [{ ...o, linkedCents: 10000 }], fours), []);
  const two = [tx({ id: 2, amountCents: -2500, postedDate: '2027-02-03' }), tx({ id: 3, amountCents: -3500, postedDate: '2027-02-06' })];
  assert.deepEqual(suggestSplits(two, acct, [{ ...o, linkedCents: 4000 }], fours), [{ orderId: 1, subsets: [[2, 3]] }]);
  assert.deepEqual(suggestSplits(two, acct, [{ ...o, linkedCents: 10000 }], fours), []);
});

test('one charge is never split across several orders', () => {
  const a = ord({ id: 1, platform: 'Costco', cost: 50, subtotalAmount: 50, taxAmount: 0 });
  const b = ord({ id: 2, platform: 'Costco', cost: 70, subtotalAmount: 70, taxAmount: 0 });
  const s = suggestAll([tx({ id: 1, amountCents: -12000, postedDate: '2027-02-03' })], acct, [a, b], fours);
  assert.equal(s.size, 0);
});

// ---- refunds and pairs ----
const ret = (o: Partial<MatchReturn> & { id: number }): MatchReturn => ({ orderId: 1, cardId: 7, refundCents: 4500, refundedDate: '2027-02-10', ...o });

test('refund: a credit for the refunded amount within 10 days is suggested; 11 days or more than the refund is not', () => {
  const hit = tx({ id: 1, amountCents: 4500, postedDate: '2027-02-20' });
  assert.deepEqual(suggestRefunds([hit], acct, [ret({ id: 5 })], fours), [{ txnId: 1, candidates: [{ returnId: 5, orderId: 1, partial: false }] }]);
  assert.deepEqual(suggestRefunds([{ ...hit, postedDate: '2027-02-21' }], acct, [ret({ id: 5 })], fours), []);
  assert.deepEqual(suggestRefunds([{ ...hit, amountCents: 4600 }], acct, [ret({ id: 5 })], fours), []);
  assert.deepEqual(suggestRefunds([{ ...hit, postedDate: '2027-02-09' }], acct, [ret({ id: 5 })], fours), []);
  assert.deepEqual(suggestRefunds([hit], acct, [ret({ id: 5 })], fours, new Set([5])), []);
  assert.deepEqual(suggestRefunds([{ ...hit, accountId: 2 }], acct, [ret({ id: 5 })], fours), []);
});

test('refund: a part refund is offered as partial, what is left shrinks, and an exact fit wins', () => {
  const part = tx({ id: 1, amountCents: 2000, postedDate: '2027-02-12' });
  assert.deepEqual(suggestRefunds([part], acct, [ret({ id: 5 })], fours), [{ txnId: 1, candidates: [{ returnId: 5, orderId: 1, partial: true }] }]);
  // 2000 already linked: 2500 is left, so a 2500 credit is the rest (not partial) and 2600 is too much.
  const rest = tx({ id: 2, amountCents: 2500, postedDate: '2027-02-15' });
  assert.deepEqual(suggestRefunds([rest], acct, [ret({ id: 5, linkedCents: 2000 })], fours), [{ txnId: 2, candidates: [{ returnId: 5, orderId: 1, partial: false }] }]);
  assert.deepEqual(suggestRefunds([{ ...rest, amountCents: 2600 }], acct, [ret({ id: 5, linkedCents: 2000 })], fours), []);
  assert.deepEqual(suggestRefunds([rest], acct, [ret({ id: 5, linkedCents: 4500 })], fours), []);
  // Two returns: one is an exact fit, the other only partly; only the exact one is offered.
  const r = suggestRefunds([rest], acct, [ret({ id: 5 }), ret({ id: 6, orderId: 2, refundCents: 2500 })], fours);
  assert.deepEqual(r, [{ txnId: 2, candidates: [{ returnId: 6, orderId: 2, partial: false }] }]);
});

test('pair: same-card charge and refund within 30 days pair; different cards or 31 days do not', () => {
  const c = tx({ id: 1, amountCents: -2599, postedDate: '2027-02-01', description: 'STREAMCO MONTHLY' });
  const r = tx({ id: 2, amountCents: 2599, postedDate: '2027-02-20', description: 'STREAMCO REFUND' });
  assert.deepEqual(suggestPairs([c, r], acct), [{ chargeId: 1, refundId: 2, days: 19 }]);
  assert.deepEqual(suggestPairs([c, { ...r, accountId: 2 }], acct), []);
  assert.deepEqual(suggestPairs([c, { ...r, postedDate: '2027-03-04' }], acct), []);
  assert.deepEqual(suggestPairs([c, { ...r, description: 'OTHERSHOP CREDIT' }], acct), []);
  assert.deepEqual(suggestPairs([c, { ...r, amountCents: 2500 }], acct), []);
});

test('suggestAll keeps the old five-argument behaviour', () => {
  const o = ord({ id: 1 });
  const t = tx({ id: 1, amountCents: -10000, postedDate: '2027-02-02' });
  const s = suggestAll([t], acct, [o], fours, new Set());
  assert.deepEqual(s.get(1), { kind: 'order', orderIds: [1] });
});

// ---- bank postings ----
const accts: BankAcctForBooks[] = [
  { id: 1, creditCardId: 7, ledgerAccountId: null }, // card
  { id: 2, creditCardId: null, ledgerAccountId: 50 }, // checking (ledger account id)
  { id: 3, creditCardId: null, ledgerAccountId: null }, // unmapped personal
];
const row = (id: number, accountId: number, postedDate: string, amountCents: number, pending = false) => ({ id, accountId, postedDate, amountCents, pending, description: `row ${id}` });
const sumLines = (d: { lines: { amountCents: number }[] }) => d.lines.reduce((s, l) => s + l.amountCents, 0);

test('card payment (transfer) posts one balanced entry dated the earlier row; the pair posts once', () => {
  const rows = [row(10, 2, '2027-02-04', -30000), row(11, 1, '2027-02-05', 30000)];
  const links = [{ txnId: 10, kind: 'transfer', refId: 11, amountCents: 30000 }, { txnId: 11, kind: 'transfer', refId: 10, amountCents: 30000 }];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO });
  assert.equal(d.length, 1);
  assert.equal(d[0].sourceKey, 'bank:10');
  assert.equal(d[0].date, '2027-02-04');
  assert.equal(sumLines(d[0]), 0);
  const byAcct = new Map(d[0].lines.map(l => [l.account, l.amountCents]));
  assert.equal(byAcct.get('card:7'), 30000); // card liability goes down (debit)
  assert.equal(byAcct.get(50), -30000); // checking down (credit)
});

test('personal spending: a debit on a mapped account is a draw, a credit a contribution; unmapped posts nothing', () => {
  const rows = [row(1, 2, '2027-02-04', -1234), row(2, 2, '2027-02-05', 500), row(3, 3, '2027-02-06', -999)];
  const links = [1, 2, 3].map(id => ({ txnId: id, kind: 'personal', refId: 0, amountCents: Math.abs(rows[id - 1].amountCents) }));
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO });
  assert.equal(d.length, 2);
  assert.ok(d.every(e => sumLines(e) === 0));
  assert.deepEqual(d[0].lines.map(l => [l.account, l.amountCents]), [['owner_draws', 1234], [50, -1234]]);
  assert.deepEqual(d[1].lines.map(l => [l.account, l.amountCents]), [[50, 500], ['owner_contributions', -500]]);
});

test('order charge posts nothing after go-live (the order posts the purchase); pending and pre-go-live rows post nothing', () => {
  const rows = [row(1, 1, '2027-02-04', -5000), row(2, 2, '2026-12-30', -100, false), row(3, 2, '2027-02-04', -100, true)];
  const links = [
    { txnId: 1, kind: 'order_charge', refId: 9, amountCents: 5000 },
    { txnId: 2, kind: 'personal', refId: 0, amountCents: 100 },
    { txnId: 3, kind: 'personal', refId: 0, amountCents: 100 },
  ];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map([[9, '2027-02-03']]), goLive: GO });
  assert.deepEqual(d, []);
});

test('pre-go-live order charged after go-live: Dr 3000 opening balance equity, Cr the card', () => {
  const rows = [row(1, 1, '2027-01-04', -8000)];
  const links = [{ txnId: 1, kind: 'order_charge', refId: 9, amountCents: 8000 }];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map([[9, '2026-12-28']]), goLive: GO });
  assert.equal(d.length, 1);
  assert.equal(d[0].sourceKey, 'bank:1:opening');
  assert.deepEqual(d[0].lines.map(l => [l.account, l.amountCents]), [['opening_balance_equity', 8000], ['card:7', -8000]]);
});

function storeWithChecking(): MemoryStore {
  const s = new MemoryStore();
  // make account id 50 exist
  for (let i = 0; i < 49; i++) s.addAccount(U, { code: `9${i}`, name: `filler ${i}`, type: 'asset', active: false });
  s.addAccount(U, { code: '1010', name: 'Checking', type: 'asset' });
  return s;
}
const liveE = (s: MemoryStore) => s.entries.filter(e => e.source !== 'reversal' && !e.reversedAt);

test('posting: second run posts nothing; undoing the link reverses; a locked month redates', async () => {
  const s = storeWithChecking();
  const rows = [row(1, 2, '2027-02-04', -1234)];
  const links = [{ txnId: 1, kind: 'personal', refId: 0, amountCents: 1234 }];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO });
  const r1 = await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  assert.equal(r1.posted, 1);
  const r2 = await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  assert.deepEqual([r2.posted, r2.reversed], [0, 0]);
  assert.equal(s.balance(U, 'owner_draws'), 1234);
  const undo = await applyDesired(s, U, [], { prefix: 'bank:' }, NOW);
  assert.equal(undo.reversed, 1);
  assert.equal(s.entries.find(e => e.source === 'reversal')?.date, '2027-03-20'); // a past entry reverses today
  assert.equal(liveE(s).length, 0);
  assert.equal(s.balance(U, 'owner_draws'), 0);

  const s2 = storeWithChecking();
  s2.lock(U, '2027-02');
  await applyDesired(s2, U, d, { prefix: 'bank:' }, NOW);
  assert.equal(liveE(s2)[0].date, '2027-03-01');
  assert.match(liveE(s2)[0].memo, /dated 2027-02-04/);
  const again = await applyDesired(s2, U, d, { prefix: 'bank:' }, NOW);
  assert.deepEqual([again.posted, again.reversed], [0, 0]);
});

test('posting: an unwanted entry dated after today reverses on its own date, not before it', async () => {
  const s = storeWithChecking();
  const d = desiredBankEntries({ rows: [row(1, 2, '2027-04-02', -1234)], links: [{ txnId: 1, kind: 'personal', refId: 0, amountCents: 1234 }], accounts: accts, orderDays: new Map(), goLive: GO });
  await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  await applyDesired(s, U, [], { prefix: 'bank:' }, NOW);
  assert.deepEqual(s.entries.filter(e => e.source === 'reversal').map(e => e.date), ['2027-04-02']);
});

test('posting: bank entries never touch order: entries; the order scope is unchanged', async () => {
  const s = storeWithChecking();
  const rows = [row(1, 2, '2027-02-04', -1234)];
  await applyDesired(s, U, desiredBankEntries({ rows, links: [{ txnId: 1, kind: 'personal', refId: 0, amountCents: 1234 }], accounts: accts, orderDays: new Map(), goLive: GO }), { prefix: 'bank:' }, NOW);
  const o = await reconcileOrders(s, U, [], { goLive: GO, now: NOW });
  assert.equal(o.reversed, 0);
  assert.equal(liveE(s).length, 1);
});

// ---- tax fill ----
const mkOrder = (o: Partial<OrderForBooks> & { id: number }): OrderForBooks => ({
  platform: 'Acme', orderDate: new Date('2027-02-10T00:00:00Z'), cost: 100, shippingCost: 0, insuranceCost: 0, returnedCost: 0,
  salePrice: null, buyerId: null, cardId: 7, cashbackAmount: 0, portalCashback: null, amexOfferDollars: null,
  bgPaidAmount: null, bfmrStatus: null, lost: false, cancelled: false, ignoredByRule: false, giftCards: [], returns: [], ...o,
});

test('tax fill: the linked charge replaces cost when tax is unknown, and the sale cost of goods follows', async () => {
  assert.equal(taxFillCents(mkOrder({ id: 1, chargeCents: 10800 })), 10800);
  assert.equal(taxFillCents(mkOrder({ id: 1, chargeCents: 12000 })), null); // outside the tax window
  assert.equal(taxFillCents(mkOrder({ id: 1, chargeCents: 9000 })), null);
  assert.equal(taxFillCents(mkOrder({ id: 1, taxAmount: 8, subtotalAmount: 100, chargeCents: 10800 })), null); // tax known: no fill
  assert.equal(chargeDifference(mkOrder({ id: 1, taxAmount: 8, subtotalAmount: 100, chargeCents: 10900 })), 100);
  assert.equal(chargeDifference(mkOrder({ id: 1, taxAmount: 8, subtotalAmount: 100, chargeCents: 10800 })), null);

  const withFill = new MemoryStore();
  const o = mkOrder({ id: 1, salePrice: 150, buyerId: null });
  await reconcileOrders(withFill, U, [{ ...o, chargeCents: 10800 }], { goLive: GO, now: NOW });
  assert.equal(withFill.balance(U, 'card:7'), -10800);
  const plain = new MemoryStore();
  await reconcileOrders(plain, U, [o], { goLive: GO, now: NOW });
  assert.equal(plain.balance(U, 'card:7'), -10000);
  // the cost of goods sold follows the filled purchase
  const cogs = (s: MemoryStore) => s.entries.flatMap(e => e.lines.map(l => ({ l, e }))).filter(x => x.l.accountId === s.accounts.find(a => a.systemKey === 'cogs_goods')?.id).reduce((t, x) => t + x.l.amountCents, 0);
  assert.equal(cogs(withFill) - cogs(plain), 800);
  // a second run posts nothing new
  const again = await reconcileOrders(withFill, U, [{ ...o, chargeCents: 10800 }], { goLive: GO, now: NOW });
  assert.deepEqual([again.posted, again.reversed], [0, 0]);
});

// ---- reconcile ----
test('statement at month end is rolled back by rows posted after it; manual beats ofx beats simplefin on one date', () => {
  const rows = [{ id: 1, postedDate: '2027-03-03', amountCents: -500, pending: false, matchStatus: 'matched', description: 'x' }, { id: 2, postedDate: '2027-03-04', amountCents: -700, pending: true, matchStatus: 'matched', description: 'y' }];
  const st = statementAtMonthEnd([{ date: '2027-03-05', balanceCents: -20000, source: 'simplefin' }, { date: '2027-03-05', balanceCents: -20001, source: 'manual' }], rows, '2027-02-28');
  assert.equal(st?.source, 'manual');
  assert.equal(st?.cents, -20001 + 500); // the pending row is not in the bank's balance yet
  assert.equal(statementAtMonthEnd([{ date: '2027-02-10', balanceCents: 1, source: 'ofx' }], rows, '2027-02-28'), null);
});

test('reconcile fixture: daily balances, two in-transit purchases and one open row tie', () => {
  // Card (statement negative when owed). Books at Feb 28 = -(statement owed) minus purchases the bank has not charged yet.
  const rows = [
    { id: 1, postedDate: '2027-02-10', amountCents: -10000, pending: false, matchStatus: 'matched', description: 'a' },
    { id: 2, postedDate: '2027-02-27', amountCents: -2500, pending: false, matchStatus: 'unmatched', description: 'open charge' },
    { id: 3, postedDate: '2027-03-02', amountCents: -4000, pending: false, matchStatus: 'matched', description: 'late' },
  ];
  // Daily balances from the bank: Feb 28 balance -12500; Mar 2 -16500 (row 3 posted). Month-end statement = -16500 + 4000.
  const statements = [{ date: '2027-03-02', balanceCents: -16500, source: 'simplefin' }];
  // Books: order a (10000, charged row 1), order b bought Feb 27 for 3000 (charge row 3 is 4000 on Mar 2, in transit),
  // order c bought Feb 26 for 1500 with no charge yet (in transit). The open row 2 is on the statement but not in the books.
  const purchases = [
    { orderId: 1, day: '2027-02-09', purchaseCents: 10000, charges: [{ postedDate: '2027-02-10', cents: 10000 }] },
    { orderId: 2, day: '2027-02-27', purchaseCents: 4000, charges: [{ postedDate: '2027-03-02', cents: 4000 }] },
    { orderId: 3, day: '2027-02-26', purchaseCents: 1500, charges: [] },
  ];
  const books = -(10000 + 4000 + 1500);
  const r = reconcileMonth({ accountId: 1, month: '2027-02', monthEnd: '2027-02-28', goLive: GO, statements, rows, booksCents: books, purchases, transfers: [] });
  assert.equal(r.statementCents, -12500);
  assert.equal(r.diffCents, books - -12500); // -3000
  const kinds = r.items.map(i => i.kind).sort();
  assert.deepEqual(kinds, ['open_row', 'order_in_transit', 'order_in_transit']);
  assert.equal(r.unexplainedCents, 0);
  assert.equal(r.status, 'explained');
  assert.ok(recOk(r.status));
  // Without the explanations the same month does not tie.
  const bare = reconcileMonth({ accountId: 1, month: '2027-02', monthEnd: '2027-02-28', goLive: GO, statements, rows: rows.map(x => ({ ...x, matchStatus: 'matched' })), booksCents: books, purchases: [], transfers: [] });
  assert.equal(bare.status, 'unexplained');
  assert.equal(recOk(bare.status), false);
});

test('reconcile: no statement balance blocks, an account with nothing is empty, a transfer straddling month end is explained', () => {
  const none = reconcileMonth({ accountId: 2, month: '2027-02', monthEnd: '2027-02-28', goLive: GO, statements: [], rows: [{ id: 1, postedDate: '2027-02-04', amountCents: -100, pending: false, matchStatus: 'matched', description: 'x' }], booksCents: -100 });
  assert.equal(none.status, 'no_balance');
  assert.equal(recOk(none.status), false);
  assert.equal(reconcileMonth({ accountId: 2, month: '2027-02', monthEnd: '2027-02-28', goLive: GO, statements: [], rows: [], booksCents: 0 }).status, 'empty');
  // Payment leaves checking Feb 28 and lands on the card Mar 1: the card's books already show it, the card's statement does not.
  const r = reconcileMonth({
    accountId: 1, month: '2027-02', monthEnd: '2027-02-28', goLive: GO,
    statements: [{ date: '2027-03-01', balanceCents: -50000 + 30000, source: 'ofx' }],
    rows: [{ id: 5, postedDate: '2027-03-01', amountCents: 30000, pending: false, matchStatus: 'matched', description: 'payment' }],
    booksCents: -20000, transfers: [{ txnId: 5, postedDate: '2027-03-01', amountCents: 30000, partnerPostedDate: '2027-02-28' }],
  });
  assert.equal(r.statementCents, -50000);
  assert.equal(r.unexplainedCents, 0);
  assert.equal(r.status, 'explained');
});

// ---- P3d: duplicate source keys (PR 46 latent bug) ----
test('one row with two posting links keeps both: one merged entry, balanced, and a second run posts nothing', async () => {
  const s = storeWithChecking();
  const rows = [row(20, 1, '2027-02-04', 3000)];
  const links = [
    { txnId: 20, kind: 'cashback', refId: 1, amountCents: 1000, note: 'cb=1000' },
    { txnId: 20, kind: 'cashback', refId: 2, amountCents: 2000, note: 'ax=2000' },
  ];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO });
  assert.equal(d.length, 1);
  assert.equal(d[0].sourceKey, 'bank:20');
  assert.equal(sumLines(d[0]), 0);
  const r1 = await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  assert.equal(r1.posted, 1);
  assert.equal(s.balance(U, 'card:7'), 3000);
  assert.equal(s.balance(U, 'cashback_card_recv'), -1000);
  assert.equal(s.balance(U, 'amex_offer_recv'), -2000);
  const r2 = await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  assert.deepEqual([r2.posted, r2.reversed], [0, 0]);
});

test('same-key merge: earliest date, memos joined, lines concatenated; distinct keys and single entries are untouched', () => {
  const e = (k: string, date: string, memo: string, amt: number) => ({ sourceKey: k, date, memo, source: 'bank' as const, lines: [{ account: 50 as const, amountCents: amt }, { account: 'owner_draws' as const, amountCents: -amt }] });
  const m = mergeSameKey([e('bank:1', '2027-02-05', 'Transfer, a', 100), e('bank:2', '2027-02-01', 'x', 5), e('bank:1', '2027-02-03', 'Personal, a', 200)]);
  assert.equal(m.length, 2);
  assert.deepEqual([m[0].sourceKey, m[0].date, m[0].memo, m[0].lines.length], ['bank:1', '2027-02-03', 'Transfer, a; Personal, a', 4]);
  assert.deepEqual(m[1], e('bank:2', '2027-02-01', 'x', 5));
});

// ---- P3d: cashback credits ----
const recv = (o: Partial<MatchRecv> & { orderId: number }): MatchRecv => ({ cardId: 7, orderDate: '2027-02-01', cbCents: 0, axCents: 0, pcCents: 0, ...o });

test('cashback: a credit equal to one order card cashback, its Amex offer, or both is matched to that order', () => {
  const rs = [recv({ orderId: 1, cbCents: 500 }), recv({ orderId: 2, axCents: 700 }), recv({ orderId: 3, cbCents: 300, axCents: 400 })];
  const one = (amt: number) => suggestCashbackCredits([tx({ id: 1, amountCents: amt, postedDate: '2027-03-01' })], acct, rs, fours);
  assert.deepEqual(one(500)[0].options.map(o => o.units[0]), [{ orderId: 1, cb: 500, ax: 0, portal: 0, cents: 500 }]);
  assert.deepEqual(one(700)[0].options.map(o => o.units[0].orderId), [2, 3]); // order 3 (300 + 400) fits too
  assert.deepEqual(one(700)[0].options[0].units[0].ax, 700);
  assert.deepEqual(one(700)[0].options.map(o => o.aggregate), [false, false]);
  assert.deepEqual(one(700 - 1), []); // near miss
  const both = suggestCashbackCredits([tx({ id: 1, amountCents: 700, postedDate: '2027-03-01' })], acct, [rs[2]], fours);
  assert.deepEqual(both[0].options[0].units[0], { orderId: 3, cb: 300, ax: 400, portal: 0, cents: 700 });
});

test('cashback: two orders that fit are both offered; no single fit falls back to exact sets of orders (suggested, aggregate)', () => {
  const two = suggestCashbackCredits([tx({ id: 1, amountCents: 500, postedDate: '2027-03-01' })], acct, [recv({ orderId: 1, cbCents: 500 }), recv({ orderId: 2, cbCents: 500 })], fours);
  assert.deepEqual(two[0].options.map(o => o.units[0].orderId), [1, 2]);
  const rs = [recv({ orderId: 9, orderDate: '2027-02-20', cbCents: 900 }), recv({ orderId: 1, orderDate: '2027-02-01', cbCents: 500 }), recv({ orderId: 2, orderDate: '2027-02-05', cbCents: 250 })];
  const agg = suggestCashbackCredits([tx({ id: 1, amountCents: 750, postedDate: '2027-03-01' })], acct, rs, fours);
  assert.equal(agg[0].options.length, 1);
  assert.equal(agg[0].options[0].aggregate, true);
  assert.deepEqual(agg[0].options[0].units.map(u => u.orderId), [1, 2]);
  // An older order may be skipped: 900 + 250, order 1 left out.
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, amountCents: 1150, postedDate: '2027-03-01' })], acct, rs, fours)[0].options.map(o => o.units.map(u => u.orderId)), [[2, 9]]);
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, amountCents: 800, postedDate: '2027-03-01' })], acct, rs, fours), []); // no set adds up to it
});

// Default description is not a rewards redemption, so only exact fits are offered (no oldest-first partial).
const cbIds = (amt: number, posted: string, rs: MatchRecv[], description = 'CREDIT') =>
  suggestCashbackCredits([tx({ id: 1, amountCents: amt, postedDate: posted, description })], acct, rs, fours).flatMap(s => s.options.map(o => o.units.map(u => u.orderId)));

test('cashback window: card cashback counts from the credit month, or the month before when the credit posts on day 1 to 7', () => {
  const rs = [recv({ orderId: 1, orderDate: '2027-01-20', cbCents: 500 }), recv({ orderId: 2, orderDate: '2027-02-10', cbCents: 600 })];
  assert.deepEqual(cbIds(600, '2027-02-28', rs), [[2]]); // same month
  assert.deepEqual(cbIds(600, '2027-03-07', rs), [[2]]); // day 7 of the next month
  assert.deepEqual(cbIds(600, '2027-03-08', rs), []); // day 8: too late
  assert.deepEqual(cbIds(500, '2027-02-07', rs), [[1]]);
  assert.deepEqual(cbIds(500, '2027-03-01', rs), []); // two months back
  assert.deepEqual(cbIds(1100, '2027-02-20', rs), []); // order 1 is outside the window, so no set either
  assert.equal(inCashbackWindow('2026-12-31', '2027-01-07'), true); // across the new year
  assert.equal(inCashbackWindow('2026-12-31', '2027-01-08'), false);
  assert.equal(inCashbackWindow('2027-02-10', '2027-02-09'), false); // never before the order
});

test('cashback window: an older order with the same amount loses to orders in the window', () => {
  const rs = [recv({ orderId: 1, orderDate: '2027-01-03', cbCents: 2000 }), recv({ orderId: 2, orderDate: '2027-02-20', cbCents: 1200 }), recv({ orderId: 3, orderDate: '2027-02-25', cbCents: 800 })];
  const s = suggestCashbackCredits([tx({ id: 1, amountCents: 2000, postedDate: '2027-03-02' })], acct, rs, fours);
  assert.deepEqual(s[0].options.map(o => o.units.map(u => u.orderId)), [[2, 3]]);
  assert.equal(s[0].options[0].aggregate, true);
});

test('cashback window: an Amex offer on its own is not held to it; with card cashback it is', () => {
  const rs = [recv({ orderId: 1, orderDate: '2026-11-03', cbCents: 300, axCents: 700 })];
  const alone = suggestCashbackCredits([tx({ id: 1, amountCents: 700, postedDate: '2027-01-20' })], acct, rs, fours);
  assert.deepEqual(alone[0].options[0].units[0], { orderId: 1, cb: 0, ax: 700, portal: 0, cents: 700 });
  assert.deepEqual(cbIds(1000, '2027-01-20', rs), []);
  assert.deepEqual(cbIds(1000, '2026-11-25', rs), [[1]]);
  assert.deepEqual(cbIds(300, '2027-01-20', rs), []);
});

test('cashback window: a rewards redemption takes only window orders, oldest first, the last in part', () => {
  const rs = [recv({ orderId: 1, orderDate: '2027-01-05', cbCents: 900 }), recv({ orderId: 2, orderDate: '2027-02-03', cbCents: 500 }), recv({ orderId: 3, orderDate: '2027-02-09', cbCents: 400 })];
  const at = (amt: number) => suggestCashbackCredits([tx({ id: 1, amountCents: amt, postedDate: '2027-02-27', description: 'MANUAL REWARDS REDEMPTION' })], acct, rs, fours);
  const s = at(650);
  assert.deepEqual(s[0].options[0].units.map(u => [u.orderId, u.cb]), [[2, 500], [3, 150]]);
  assert.equal(s[0].options[0].partial, true);
  assert.deepEqual(at(1000), []); // more than the window holds; January's cashback does not count
});

test('rewards by charge: each redemption goes to the shipments charged just before it, across orders and months', () => {
  const at = (id: number, amountCents: number, postedDate: string) => tx({ id, amountCents, postedDate, description: 'MANUAL REWARDS REDEMPTION' });
  const c = (day: string, cents: number, accountId = 1) => ({ accountId, day, cents });
  const read = (t: MatchTxn, rs: MatchRecv[]) => suggestCashbackCredits([t], acct, rs, fours).flatMap(s => s.options.map(o => [o.partial ?? false, ...o.units.map(u => `${u.orderId}:${u.cents}`)]));
  const rs = [
    recv({ orderId: 1, orderDate: '2027-01-30', cbCents: 3000, charges: [c('2027-02-07', 3000)] }),
    recv({ orderId: 2, orderDate: '2027-01-31', cbCents: 12000, charges: [c('2027-02-05', 12000)] }),
    recv({ orderId: 3, orderDate: '2027-02-01', cbCents: 10500, charges: [c('2027-02-07', 3500), c('2027-02-09', 7000)] }),
    recv({ orderId: 4, orderDate: '2027-02-01', cbCents: 9600, charges: [c('2027-02-05', 6400), c('2027-02-08', 3200)] }),
  ];
  assert.deepEqual(read(at(1, 12900, '2027-02-10'), rs), [[false, '4:6400', '1:3000', '3:3500']]);
  assert.deepEqual(read(at(1, 3200, '2027-02-10'), rs), [[false, '4:3200']]);
  assert.deepEqual(read(at(1, 19000, '2027-02-11'), rs), [[false, '2:12000', '3:7000']]);
  // Short pay: nothing fits exactly, so the oldest charges are offered first, never a charge on another card's account.
  const short = [
    recv({ orderId: 5, orderDate: '2027-02-06', cbCents: 5000, charges: [c('2027-02-11', 5000)] }),
    recv({ orderId: 6, orderDate: '2027-02-06', cbCents: 8000, charges: [c('2027-02-09', 8000)] }),
    recv({ orderId: 7, orderDate: '2027-02-06', cbCents: 4100, charges: [c('2027-02-09', 4100, 2)] }),
  ];
  assert.deepEqual(read(at(1, 10000, '2027-02-13'), short), [[true, '6:8000', '5:2000']]);
  // A charge after the credit or more than ten days before it earns nothing in it.
  const late = [recv({ orderId: 8, orderDate: '2027-01-02', cbCents: 500, charges: [c('2027-01-31', 200), c('2027-02-12', 300)] })];
  assert.deepEqual(read(at(1, 200, '2027-02-11'), late), []);
  assert.deepEqual(read(at(1, 200, '2027-02-10'), late), [[false, '8:200']]);
});

test('exact sets: every set that fits up to the cap, oldest orders first, any order may be skipped', () => {
  const u = (orderId: number, cents: number, date: string) => ({ orderId, cb: cents, ax: 0, portal: 0, cents, date });
  const units = [u(4, 300, '2027-02-04'), u(1, 100, '2027-02-01'), u(2, 200, '2027-02-02'), u(3, 300, '2027-02-03')];
  const ids = (sets: { orderId: number }[][]) => sets.map(s => s.map(x => x.orderId));
  assert.deepEqual(ids(exactSubsets(units, 600)), [[1, 2, 3], [1, 2, 4], [3, 4]]);
  assert.equal(exactSubsets(units, 600, 2).length, 2);
  assert.deepEqual(exactSubsets(units, 100), []); // one order alone is not a set
  assert.deepEqual(exactSubsets(units, 50), []);
  assert.deepEqual(exactSubsets(units, 0), []);
  // Too large for the table: only the oldest-first sum is tried, and it stays fast.
  const big = Array.from({ length: 200 }, (_, i) => u(i + 1, 50_000, `2027-02-${String(1 + (i % 28)).padStart(2, '0')}`));
  const t0 = performance.now();
  assert.deepEqual(ids(exactSubsets(big, 100_000)), [[1, 29]]);
  assert.ok(performance.now() - t0 < 500);
});

test('cashback: only credits on the order card; not debits, not a plain bank account, not before the order', () => {
  const rs = [recv({ orderId: 1, cbCents: 500 })];
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, accountId: 2, amountCents: 500, postedDate: '2027-03-01' })], acct, rs, fours), []);
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, accountId: 3, amountCents: 500, postedDate: '2027-03-01' })], acct, rs, fours), []);
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, amountCents: -500, postedDate: '2027-03-01' })], acct, rs, fours), []);
  assert.deepEqual(suggestCashbackCredits([tx({ id: 1, amountCents: 500, postedDate: '2027-01-30' })], acct, rs, fours), []);
});

test('cashback: portal payments look back 120 days, exact order first, aggregate always flagged', () => {
  const rs = [recv({ orderId: 1, orderDate: '2026-11-01', pcCents: 400 }), recv({ orderId: 2, orderDate: '2026-12-15', pcCents: 600, cardId: null })];
  const t = (amt: number, d: string) => tx({ id: 1, accountId: 3, amountCents: amt, postedDate: d });
  assert.deepEqual(suggestPortalCashback([t(600, '2027-02-20')], rs)[0].options.map(o => o.units[0].orderId), [2]);
  assert.equal(suggestPortalCashback([t(1000, '2027-02-20')], rs)[0].options[0].aggregate, true);
  assert.deepEqual(suggestPortalCashback([t(1000, '2027-03-05')], rs), []); // order 1 is 124 days back
  assert.equal(suggestPortalCashback([t(400, '2027-03-01')], rs)[0].options[0].units[0].orderId, 1); // 120 days, still in
  assert.deepEqual(suggestPortalCashback([t(-400, '2027-02-20')], rs), []);
});

test('suggestAll: a card credit that fits cashback is a cashback suggestion; card cashback comes after refunds', () => {
  const s = suggestAll([tx({ id: 1, amountCents: 500, postedDate: '2027-03-01' })], acct, [], fours, new Set(), { recvs: [recv({ orderId: 1, cbCents: 500 })] });
  assert.equal(s.get(1)?.kind, 'cashback');
  const none = suggestAll([tx({ id: 1, amountCents: 500, postedDate: '2027-03-01' })], acct, [], fours);
  assert.equal(none.size, 0);
});

test('cashback note round-trips; an unreadable note on a card link means all card cashback', () => {
  assert.equal(cashbackNote({ cb: 300, ax: 400 }), 'cb=300,ax=400');
  assert.deepEqual(parseCashbackNote('cb=300,ax=400', 700), { cb: 300, ax: 400, portal: 0 });
  assert.deepEqual(parseCashbackNote('ax=700', 700), { cb: 0, ax: 700, portal: 0 });
  assert.deepEqual(parseCashbackNote('portal', 700), { cb: 0, ax: 0, portal: 700 });
  assert.deepEqual(parseCashbackNote(null, 700), { cb: 700, ax: 0, portal: 0 });
  assert.deepEqual(parseCashbackNote('cb=1', 700), { cb: 700, ax: 0, portal: 0 }); // does not add up
});

test('postings: cashback (card and portal) and Darkbloom credits each post one balanced entry; a second run posts nothing', async () => {
  const s = storeWithChecking();
  const rows = [row(30, 1, '2027-02-04', 500), row(31, 2, '2027-02-05', 400), row(32, 2, '2027-02-06', 900), row(33, 3, '2027-02-06', 100)];
  const links = [
    { txnId: 30, kind: 'cashback', refId: 1, amountCents: 500, note: 'cb=500' },
    { txnId: 31, kind: 'cashback', refId: 2, amountCents: 400, note: 'portal' },
    { txnId: 32, kind: 'darkbloom', refId: 0, amountCents: 900 },
    { txnId: 33, kind: 'darkbloom', refId: 0, amountCents: 100 }, // unmapped account: nothing
  ];
  const d = desiredBankEntries({ rows, links, accounts: accts, orderDays: new Map(), goLive: GO });
  assert.equal(d.length, 3);
  assert.ok(d.every(e => sumLines(e) === 0));
  assert.deepEqual(d[0].lines.map(l => [l.account, l.amountCents, l.orderId ?? null]), [['card:7', 500, null], ['cashback_card_recv', -500, 1]]);
  assert.deepEqual(d[1].lines.map(l => [l.account, l.amountCents]), [[50, 400], ['cashback_portal_recv', -400]]);
  assert.deepEqual(d[2].lines.map(l => [l.account, l.amountCents]), [[50, 900], ['darkbloom_balance', -900]]);
  await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  const r2 = await applyDesired(s, U, d, { prefix: 'bank:' }, NOW);
  assert.deepEqual([r2.posted, r2.reversed], [0, 0]);
  assert.equal(s.balance(U, 'darkbloom_balance'), -900);
  assert.equal((await applyDesired(s, U, [], { prefix: 'bank:' }, NOW)).reversed, 3); // undoing the links reverses all three
});

// ---- P3d: rules ----
const rule = (o: Partial<MatchRuleIn> & { id: number }): MatchRuleIn => ({ bankAccountId: null, pattern: 'acme', isRegex: false, sign: 'any', minCents: null, maxCents: null, action: 'personal', enabled: true, ...o });
const T = (o: Partial<MatchTxn> = {}) => tx({ id: 1, accountId: 2, amountCents: -1000, postedDate: '2027-02-10', description: 'ACME Coffee #44', ...o });

test('rule: case-insensitive substring, sign, min/max on the amount, account, enabled', () => {
  assert.equal(ruleMatches(rule({ id: 1, pattern: 'acme COFFEE' }), T()), true);
  assert.equal(ruleMatches(rule({ id: 1, pattern: 'beta' }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, sign: 'credit' }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, sign: 'debit' }), T()), true);
  assert.equal(ruleMatches(rule({ id: 1, minCents: 1001 }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, minCents: 1000, maxCents: 1000 }), T()), true);
  assert.equal(ruleMatches(rule({ id: 1, maxCents: 999 }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, bankAccountId: 3 }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, bankAccountId: 2 }), T()), true);
  assert.equal(ruleMatches(rule({ id: 1, enabled: false }), T()), false);
});

test('rule: a regex matches case-insensitively; an invalid regex never matches and never throws', () => {
  assert.equal(ruleMatches(rule({ id: 1, isRegex: true, pattern: '^acme\\s+cof+ee #\\d+$' }), T()), true);
  assert.equal(ruleMatches(rule({ id: 1, isRegex: true, pattern: '(' }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, isRegex: true, pattern: '[' }), T()), false);
  assert.equal(ruleMatches(rule({ id: 1, isRegex: true, pattern: 'a'.repeat(300) }), T({ description: 'a'.repeat(300) })), false);
  assert.deepEqual(matchRules([T()], [rule({ id: 1, isRegex: true, pattern: '(*' })], new Set([2])), []);
  assert.equal(ruleMatches(rule({ id: 1, pattern: '' }), T()), false);
});

test('rules: the first enabled rule by id wins, even if a later one would also match', () => {
  const hits = matchRules([T()], [rule({ id: 9, action: 'darkbloom' }), rule({ id: 2, action: 'personal' }), rule({ id: 1, enabled: false, action: 'ignore' })], new Set([2]));
  assert.deepEqual(hits, [{ txnId: 1, ruleId: 2, action: 'personal' }]);
});

test('rules: ignore acts only on unmapped accounts; on a mapped account it does nothing and a later rule does not take over', () => {
  const rs = [rule({ id: 1, action: 'ignore' }), rule({ id: 2, action: 'personal' })];
  assert.deepEqual(matchRules([T()], rs, new Set([2])), []);
  assert.deepEqual(matchRules([T()], rs, new Set()), [{ txnId: 1, ruleId: 1, action: 'ignore' }]);
});

test('rules: cost needs a category and a debit on a mapped account; darkbloom and portal need a credit', () => {
  assert.deepEqual(matchRules([T()], [rule({ id: 1, action: 'cost', costCategory: 'postage' })], new Set([2])).map(h => h.action), ['cost']);
  assert.deepEqual(matchRules([T()], [rule({ id: 1, action: 'cost' })], new Set([2])), []);
  assert.deepEqual(matchRules([T()], [rule({ id: 1, action: 'cost', costCategory: 'postage' })], new Set()), []);
  assert.deepEqual(matchRules([T({ amountCents: 1000 })], [rule({ id: 1, action: 'cost', costCategory: 'postage' })], new Set([2])), []);
  assert.deepEqual(matchRules([T()], [rule({ id: 1, action: 'darkbloom' })], new Set([2])), []);
  assert.deepEqual(matchRules([T({ amountCents: 1000 })], [rule({ id: 1, action: 'darkbloom' })], new Set([2])).map(h => h.action), ['darkbloom']);
  assert.deepEqual(matchRules([T({ amountCents: 1000 })], [rule({ id: 1, action: 'cashback_portal' })], new Set([2])).map(h => h.action), ['cashback_portal']);
});

test('rules: transfer_to links an open opposite row on that account (exact amount, 5 days), else leaves the row open', () => {
  const out = T({ id: 1, accountId: 2, amountCents: -5000, description: 'XFER TO SAVINGS' });
  const inn = T({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-12', description: 'deposit' });
  const r = rule({ id: 1, pattern: 'xfer to', action: 'transfer_to:3' });
  assert.deepEqual(matchRules([out, inn], [r], new Set([2, 3])), [{ txnId: 1, ruleId: 1, action: 'transfer_to:3', partnerId: 2 }]);
  assert.deepEqual(matchRules([out], [r], new Set([2, 3])), []);
  assert.deepEqual(matchRules([out, { ...inn, amountCents: 4999 }], [r], new Set([2, 3])), []);
  assert.deepEqual(matchRules([out, { ...inn, postedDate: '2027-02-16' }], [r], new Set([2, 3])), []);
  assert.deepEqual(matchRules([out, { ...inn, accountId: 1 }], [r], new Set([2, 3])), []);
  assert.deepEqual(matchRules([out, { ...inn, amountCents: -5000 }], [r], new Set([2, 3])), []);
});

test('rules: a row that already got its own hit is not taken as another row\'s transfer partner (finding 8)', () => {
  const personal = tx({ id: 10, accountId: 2, amountCents: -5000, postedDate: '2027-02-10', description: 'ACME personal' });
  const xfer = tx({ id: 11, accountId: 3, amountCents: 5000, postedDate: '2027-02-10', description: 'XFER in' });
  const hits = matchRules([personal, xfer], [rule({ id: 1, pattern: 'personal', action: 'personal' }), rule({ id: 2, pattern: 'xfer', action: 'transfer_to:2' })], new Set([2, 3]));
  assert.deepEqual(hits, [{ txnId: 10, ruleId: 1, action: 'personal' }]);
});

// ---- an order number in the descriptor (Walmart cuts it to its first 13 digits) ----
test('order number: a 12+ digit run the order number starts with is a hit; short or foreign runs are not', () => {
  assert.equal(orderNumberHit('200099990000111', 'WALMART2000999900001BENTONVILLE AR'), true);
  assert.equal(orderNumberHit('200099990000111', 'WALMART 200099990000111'), true);
  assert.equal(orderNumberHit('200099990000111', 'WALMART2000999900002BENTONVILLE AR'), false);
  assert.equal(orderNumberHit('200099990000111', 'WALMART20009999000 BENTONVILLE'), false); // 11 digits: too short to trust
  assert.equal(orderNumberHit(null, 'WALMART2000999900001BENTONVILLE AR'), false);
});

test('order number: same-amount Walmart charges each link to the order their descriptor names, without asking', () => {
  const a = ord({ id: 61, platform: 'Walmart', orderNumber: '200099990000111', cost: 398, subtotalAmount: 398, orderDate: '2027-02-01' });
  const b = ord({ id: 62, platform: 'Walmart', orderNumber: '200088880000222', cost: 398, subtotalAmount: 398, orderDate: '2027-02-01' });
  const ta = tx({ id: 71, amountCents: -39800, postedDate: '2027-02-03', description: 'WALMART2000999900001BENTONVILLE AR' });
  const tb = tx({ id: 72, amountCents: -39800, postedDate: '2027-02-03', description: 'WALMART2000888800002BENTONVILLE AR' });
  const sug = suggestAll([ta, tb], acct, [a, b], fours);
  assert.deepEqual(sug.get(71), { kind: 'order', orderIds: [61], byNumber: true });
  assert.deepEqual(sug.get(72), { kind: 'order', orderIds: [62], byNumber: true });
  assert.deepEqual([...orderNumberAutoPicks(sug)], [[71, 61], [72, 62]]);
});

test('order number: no auto-link when another open row is offered the same order, or the charge is late', () => {
  const a = ord({ id: 63, platform: 'Walmart', orderNumber: '200077770000333', cost: 50, subtotalAmount: 50 });
  const named = tx({ id: 73, amountCents: -5000, postedDate: '2027-02-02', description: 'WALMART2000777700003BENTONVILLE AR' });
  const plain = tx({ id: 74, amountCents: -5000, postedDate: '2027-02-02', description: 'WALMART.COM' });
  const sug = suggestAll([named, plain], acct, [a], fours);
  assert.equal(orderNumberAutoPicks(sug).size, 0);
  const late = new Map([[75, { kind: 'order' as const, orderIds: [63], byNumber: true, late: true }]]);
  assert.equal(orderNumberAutoPicks(late).size, 0);
});
