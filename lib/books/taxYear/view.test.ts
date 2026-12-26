import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NO_STATE, type TaxOrder, salesTaxCsv, salesTaxReport, shipState } from './salesTax.ts';
import { coverage, unexplainedRows, yearEvents, type YearBankRow } from './view.ts';
import { accountantList, type AccountantInput } from './accountant.ts';
import { ShadowStore } from './shadowStore.ts';
import { applyDesired } from '../reconcile.ts';
import type { OrderForBooks } from '../orderPostings.ts';

test('the ship-to state is read from every way the stores write an address', () => {
  for (const [a, s] of [
    ['1 Example Way, Newark, DE 19720', 'DE'], ['1 Example Way\nNewark, US-NH, 03051-4905\nUSA', 'NH'], ['1 Example Way Hudson NH 03051', 'NH'], ['Unit 9, Portland, OR 97230, United States', 'OR'],
    ['12345 IN St, Newark, DE 19720', 'DE'], ['Newark, DE', 'DE'], ['1 Example Way, Testville, ZZ, 00000', null], ['', null], [null, null], ['Somewhere', null],
  ] as const) assert.equal(shipState(a), s, String(a));
});

const tax = (o: Partial<TaxOrder> = {}): TaxOrder => ({ id: 1, store: 'Acme', day: '2026-03-05', address: 'Newark, DE 19720', taxAmount: 5, subtotalAmount: 100, cost: 105, hasGroup: true, sold: true, paidByPerson: false, cancelled: false, giftCards: false, returned: false, personal: false, darkbloom: false, ...o });

test('sales tax counts orders sold to groups only; unknown tax is counted, never taken as zero', () => {
  const r = salesTaxReport([
    tax(), tax({ id: 2, store: 'Bolt', taxAmount: 1.23, address: 'Reno, NV 89501', day: '2026-04-01' }), tax({ id: 3, taxAmount: 0 }), tax({ id: 4, taxAmount: null, cost: 50 }), tax({ id: 5, taxAmount: null, giftCards: true, address: null }),
    tax({ id: 6, personal: true }), tax({ id: 7, darkbloom: true, personal: true }), tax({ id: 8, cancelled: true }), tax({ id: 9, hasGroup: false }), tax({ id: 10, sold: false }), tax({ id: 11, paidByPerson: true }), tax({ id: 12, day: '2025-12-31' }), tax({ id: 13, day: '2027-01-01' }),
  ], 2026);
  assert.deepEqual([r.orders, r.taxCents, r.knownOrders, r.zeroOrders, r.unknownOrders, r.unknownCostCents, r.unknownGiftCardOrders], [5, 623, 3, 1, 2, 15500, 1]);
  assert.deepEqual(r.leftOut, { personal: 1, darkbloom: 1, cancelled: 1, noGroup: 1, notSold: 1, paidByPerson: 1 });
  assert.deepEqual(r.byState.map(g => [g.key, g.taxCents, g.unknown]), [['DE', 500, 1], ['NV', 123, 0], [NO_STATE, 0, 1]]);
  for (const g of [r.byStore, r.byState, r.byMonth]) assert.equal(g.reduce((s, x) => s + x.taxCents, 0), r.taxCents);
  assert.match(salesTaxCsv(r), /TOTAL,,,5,6\.23,2/);
});

const row = (o: Partial<YearBankRow> = {}): YearBankRow => ({ id: 1, accountId: 1, accountName: 'A', mapped: true, postedDate: '2026-02-01', amountCents: -1000, description: 'X', pending: false, matchStatus: 'matched', links: [{ kind: 'cost', amountCents: 1000, note: null }], ...o });

test('a bank row is unexplained until its links add up and its account is in the books', () => {
  const r = unexplainedRows([
    row(), row({ id: 2, matchStatus: 'unmatched', links: [] }), row({ id: 3, matchStatus: 'suggested', links: [] }), row({ id: 4, links: [] }), row({ id: 5, links: [{ kind: 'cost', amountCents: 900, note: null }] }),
    row({ id: 6, mapped: false }), row({ id: 7, matchStatus: 'ignored', links: [] }), row({ id: 8, matchStatus: 'unmatched', postedDate: '2027-01-01' }), row({ id: 9, pending: true }),
    row({ id: 10, amountCents: 500, links: [{ kind: 'payout', amountCents: 500, note: null }, { kind: 'payout_shortfall', amountCents: 30, note: 'shortfall:more' }] }),
    row({ id: 11, amountCents: 500, links: [{ kind: 'payout', amountCents: 500, note: null }, { kind: 'payout_shortfall', amountCents: 30, note: 'shortfall:fee' }] }),
  ]);
  assert.deepEqual(r.map(x => x.id), [2, 3, 4, 5, 6, 9, 10]);
});

test('an account whose rows do not cover the year says so', () => {
  const c = coverage([{ id: 1, name: 'A', closedOn: null }, { id: 2, name: 'B', closedOn: null }, { id: 3, name: 'C', closedOn: '2026-06-01' }],
    [row({ postedDate: '2026-04-01' }), row({ postedDate: '2026-12-20' }), row({ accountId: 3, postedDate: '2026-01-02' })], []);
  assert.deepEqual(c.map(x => x.gap), ['Nothing before 2026-04-01', 'No 2026 rows', null]);
});

const order = (o: Partial<OrderForBooks> = {}): OrderForBooks => ({ id: 1, platform: 'Acme', orderDate: '2026-10-05T20:00:00Z', cost: 10, shippingCost: 0, salePrice: 12, buyerId: 1, cardId: null, cashbackAmount: 0, portalCashback: null, amexOfferDollars: null, bgPaidAmount: null, bfmrStatus: null, lost: false, cancelled: false, ignoredByRule: false, giftCards: [], returns: [], ...o });

test('an event with no date uses the year-end record: still on hand then means it sold after', () => {
  const base = { stamps: new Map(), evidence: new Map(), goLives: new Set(['2027-01-01']), now: new Date('2027-02-01T20:00:00Z') };
  const day = (yearEnd: Parameters<typeof yearEvents>[1]['yearEnd'], o = order({ bgPaidAmount: 12 })) => { const r = yearEvents([o], { ...base, yearEnd }); return [r.events.get(1)!.get('sold'), r.events.get(1)!.get('paid'), r.estimated.get(1)?.length ?? 0]; };
  assert.deepEqual(day(null), ['2026-10-05', '2026-10-05', 2]);
  assert.deepEqual(day({ held: new Set([1]), owed: new Set() }), ['2027-01-01', '2027-01-01', 0]);
  assert.deepEqual(day({ held: new Set(), owed: new Set([1]) }), ['2026-10-05', '2027-01-01', 1]);
  const r = yearEvents([order()], { ...base, stamps: new Map([[1, [{ event: 'sold', date: '2026-11-01', inferred: false }]]]), yearEnd: { held: new Set([1]), owed: new Set() } });
  assert.deepEqual(r.conflicts, [{ orderId: 1, event: 'sold', date: '2026-11-01' }]);
});

test('the shadow books behave like the real reconciler: a second run posts nothing', async () => {
  const s = new ShadowStore();
  const d = [{ sourceKey: 'cost:1', date: '2026-02-01', memo: 'x', source: 'cost' as const, lines: [{ account: 'exp_other', amountCents: 5 }, { account: 'owner_contributions', amountCents: -5 }] }];
  const now = new Date('2026-12-26T20:00:00Z');
  assert.equal((await applyDesired(s, 1, d, { prefix: 'cost:' }, now)).posted, 1);
  assert.deepEqual([(await applyDesired(s, 1, d, { prefix: 'cost:' }, now)).posted, (await applyDesired(s, 1, [], { prefix: 'cost:' }, now)).reversed], [0, 1]);
  assert.equal((await s.livePosted(1, 'cost:')).length, 0);
});

test('the accountant list states facts and asks; it never recommends', () => {
  const i: AccountantInput = {
    lines: [], tally: [], owner: true, yearCosts: [{ category: 'hardware', amountCents: 20000, businessPct: 50 }], darkbloomHardwareCents: 300000, cashbackCents: 1200, costcoRewardCents: 0,
    salesTax: salesTaxReport([tax(), tax({ id: 2, taxAmount: null })], 2026), taxFilledCents: 0, loanCostCents: 900, commissions: [{ payee: 'Pat Example', amountCents: 500 }, { payee: 'Pat Example', amountCents: 200 }], owedNotReceived: { cents: 100, orders: 1 }, startUnknown: true,
  };
  const l = accountantList(i);
  for (const t of ['Equipment', 'Card and portal rewards', 'Sales tax paid on goods that were resold', 'Loan interest and fees', 'Commissions paid to people']) assert.ok(l.some(x => x.topic === t), t);
  assert.match(l.find(x => x.topic === 'Equipment')!.fact, /\$3,000\.00.*\$100\.00/);
  assert.match(l.find(x => x.topic === 'Commissions paid to people')!.fact, /Pat Example \$7\.00/);
  for (const x of l) { assert.match(x.ask, /\?$/); assert.doesNotMatch(`${x.fact} ${x.ask}`, /you should|we recommend|deduct this/i); }
});
