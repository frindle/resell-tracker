import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moneyMissing, moneyReport, closureFor, NEVER_PAID_DAYS, type MoneyInput, type MoneyOrder } from './moneyMissing.ts';

// Made-up data only.
const NOW = new Date('2026-06-20T19:00:00Z');
const ago = (n: number) => new Date(NOW.getTime() - n * 86400000);
const base: MoneyOrder = {
  id: 1, orderNumber: 'X-1', platform: 'Acme', buyerId: 7, buyerName: 'Group A', orderDate: ago(60), cost: 90, salePrice: null,
  salePriceSynced: false, bgExpectedPayout: 100, bgPaidAmount: null, bgClaimPaidAmount: null, bgClaimId: null, bgShortPaid: null, bgPaidAt: null, bgCredited: false, bfmrStatus: null,
  buyerMismatch: false, overdueAt: null, lost: false, locked: false, cancelled: false, trackingNumbers: null,
  trackingSubmittedToBg: false, blockedAddressPattern: null, belowCostAlert: null, bfmrRejectedItems: null, staleOpenReturn: false, delivery: null,
  paidBy: null, returnedCost: 0, spent: 90, units: 1, returns: [], depositedCents: 0, giftCards: [], portalCashback: null, portalPaidCents: 0,
};
const o = (id: number, over: Partial<MoneyOrder> = {}): MoneyOrder => ({ ...base, id, ...over });
const run = (orders: MoneyOrder[], over: Partial<MoneyInput> = {}) => moneyMissing({ orders, shortfalls: new Map(), cancelled: [], groupShorts: [], rewards: [], now: NOW, ...over });
const brief = (orders: MoneyOrder[], over: Partial<MoneyInput> = {}) => run(orders, over).map(i => [i.key, i.reason, i.amountCents]).sort();
const ret = (id: number, over = {}) => ({ id, status: 'requested', quantity: 1, refundAmount: null, openedAt: ago(30), ...over });

test('a paid order, a new sale, one not due yet, stock with no group, and orders that are not work are not listed', () => {
  assert.deepEqual(run([
    o(1, { salePriceSynced: true, bgPaidAmount: 100 }), o(2, { bgPaidAmount: 99.97 }), o(3, { orderDate: ago(NEVER_PAID_DAYS - 1) }),
    o(4, { overdueAt: new Date(NOW.getTime() + 5 * 86400000) }), o(5, { buyerId: null, buyerName: null }),
    o(6, { cancelled: true }), o(7, { ignoredByRule: true }), o(8, { blockedAddressPattern: 'Home' }),
    o(9, { bgPaidAmount: 60, overdueAt: new Date(NOW.getTime() + 86400000) }), // the rest is not due yet
  ]), []);
});

test('no age limit: a final short pay and an unpaid sale from two years ago are listed', () => {
  assert.deepEqual(brief([o(1, { orderDate: ago(730), bgPaidAmount: 80, bgPaidAt: ago(700), bgCredited: true, bgShortPaid: 20 }), o(2, { orderDate: ago(730) })]),
    [['order:1:short', 'short_paid', 2000], ['order:2:unpaid', 'never_paid', 10000]]);
});

test('credited by the group and never paid is listed: the to-do rules skip it', () => {
  assert.deepEqual(brief([o(1, { bgCredited: true }), o(2, { bfmrStatus: 'processed' })]), [['order:1:unpaid', 'never_paid', 10000], ['order:2:unpaid', 'never_paid', 10000]]);
});

test('an order that shipped late is waited for from the day it shipped', () => {
  const late = { orderDate: ago(NEVER_PAID_DAYS + 5), bgCredited: true };
  assert.deepEqual(run([o(1, { ...late, shippedAt: ago(12) })]), []);
  assert.equal(run([o(1, { ...late, shippedAt: ago(NEVER_PAID_DAYS) })])[0].ageDays, NEVER_PAID_DAYS);
});

test('past the due date counts at once; the day itself does not', () => {
  const due = (d: string) => new Date(`${d}T00:00:00Z`);
  assert.deepEqual(brief([o(1, { orderDate: ago(5), overdueAt: due('2026-06-19') }), o(2, { orderDate: ago(5), overdueAt: due('2026-06-20') })]), [['order:1:unpaid', 'never_paid', 10000]]);
});

test('one order that is short paid, overdue and short in the bank is one item', () => {
  const x = o(1, { bgPaidAmount: 70, bgPaidAt: ago(20), overdueAt: ago(10), depositedCents: 6000 });
  assert.deepEqual(brief([x]), [['order:1:short', 'short_paid', 3000]]);
  // The bank got less than the group says it paid: the whole gap, once.
  assert.deepEqual(brief([x], { shortfalls: new Map([[1, 4000]]) }), [['order:1:short', 'short_paid', 4000]]);
});

test('delivered and not credited, once', () => {
  assert.deepEqual(brief([o(1, { orderDate: ago(20), delivery: { state: 'delivered', daysSinceDelivered: 12, lateReceipt: true } })]), [['order:1:unpaid', 'not_credited', 10000]]);
});

test('lost: listed until a claim pays, the store refunds, or the group pays', () => {
  const lost = { lost: true, orderDate: ago(5) };
  assert.deepEqual(brief([o(1, lost)]), [['order:1:unpaid', 'lost', 10000]]);
  assert.deepEqual(run([o(1, { ...lost, bgClaimPaidAmount: 90 }), o(2, { ...lost, bgPaidAmount: 100 }), o(3, { ...lost, returns: [ret(1, { status: 'refunded', refundAmount: 90 })] })]), []);
  assert.match(run([o(1, { ...lost, bgClaimId: 'CL-1' })])[0].detail, /claim is on file/i);
});

test('a paid claim settles the order whatever else is wrong with it, even when it paid less than expected', () => {
  const claim = { bgClaimId: 'CL-1', bgClaimPaidAmount: 60 };
  const orders = [
    o(1, { ...claim, lost: true }),
    o(2, { ...claim, bgPaidAmount: 20, bgPaidAt: ago(5), buyerName: 'BuyingGroup.com', hasBgLink: true }),
    o(3, { ...claim, overdueAt: ago(20) }),
    o(4, { ...claim, bgCredited: true, bgShortPaid: 40 }),
    o(5, { ...claim, delivery: { state: 'delivered', daysSinceDelivered: 40, lateReceipt: true } }),
  ];
  assert.deepEqual(run(orders, {
    shortfalls: new Map(orders.map(x => [x.id, 4000])),
    groupShorts: orders.map(x => ({ orderIds: [x.id], unitsShort: 1, detail: 'one short', since: null })),
  }), []);
  assert.deepEqual(run(orders, { groupShorts: [{ orderIds: [2], key: 'tier:1', amountCents: 500, detail: 'low tier', since: ago(3) }] }), []);
});

test('an unpaid order keeps its key when it is marked lost', () => {
  assert.equal(run([o(1)])[0].key, run([o(1, { lost: true })])[0].key);
});

test('returned units are not owed by the group; their refund is owed by the store', () => {
  // 1 of 2 units back, refund not here yet: 50 from the group, 45 from the store.
  assert.deepEqual(brief([o(1, { units: 2, returns: [ret(5)] })]), [['order:1:unpaid', 'never_paid', 5000], ['refund:5', 'refund', 4500]]);
  // Everything back: the store only.
  assert.deepEqual(brief([o(1, { returns: [ret(5)] })]), [['refund:5', 'refund', 9000]]);
  assert.deepEqual(run([o(1, { returns: [ret(5, { openedAt: ago(5) })] })]), []); // still early
  assert.deepEqual(brief([o(1, { returns: [ret(5, { status: 'refunded', refundAmount: 90, noBankCredit: true })] })]), [['refund:5', 'refund', 9000]]);
});

test('a cancelled order still charged is one refund item, also when a return is open on it', () => {
  const cancelled = [{ orderId: 1, platform: 'Acme', missingCents: 9000, lastChargeDay: ago(20), reviewed: true }];
  const items = run([o(1, { cancelled: true, returns: [ret(5)] })], { cancelled });
  assert.deepEqual(items.map(i => [i.key, i.amountCents]), [['cancel:1', 9000]]);
  assert.match(items[0].detail, /reviewed in Books/);
});

test('portal cash back: after the wait, less what the bank shows, scaled for returns', () => {
  const paid = { salePriceSynced: true, bgPaidAmount: 100, portalCashback: 9 };
  assert.deepEqual(brief([o(1, { ...paid, orderDate: ago(89) }), o(2, { ...paid, orderDate: ago(91) }), o(3, { ...paid, orderDate: ago(400), portalPaidCents: 900 }), o(4, { ...paid, orderDate: ago(400), portalPaidCents: 400 }),
    o(5, { ...paid, orderDate: ago(400), returns: [ret(5, { status: 'refunded', refundAmount: 90 })] }), o(6, { ...paid, orderDate: ago(400), returnedCost: 90 })]), [['portal:2', 'portal', 900], ['portal:4', 'portal', 500]]);
});

test('gift cards: only the ones submitted for sale are owed, and only when due', () => {
  const card = (over = {}) => ({ submittedAt: ago(45), soldFor: 40, dueAt: null, ...over });
  assert.deepEqual(run([o(1, { giftCards: [card({ submittedAt: null })] }), o(2, { giftCards: [card({ dueAt: new Date(NOW.getTime() + 86400000) })] })]), []);
  assert.deepEqual(brief([o(1, { giftCards: [card(), card({ submittedAt: null })] })]), [['order:1:unpaid', 'never_paid', 4000]]);
});

test('no expected amount: listed as unknown, and counted without being summed', () => {
  const items = run([o(1, { bgExpectedPayout: null }), o(2)]);
  assert.deepEqual(items.map(i => i.amountCents), [10000, null]);
  assert.deepEqual(moneyReport(items).total, { count: 2, cents: 10000, unknown: 1 });
});

test('BuyingGroup short pay carries the claim deadline, 14 LA days after the payment', () => {
  const [bg, other] = run([o(1, { buyerName: 'BuyingGroup.com', hasBgLink: true, bgPaidAmount: 70, bgPaidAt: new Date('2026-06-10T19:00:00Z') }), o(2, { bgPaidAmount: 80, bgPaidAt: ago(3) })]);
  assert.equal(bg.deadline, '2026-06-24');
  assert.equal(other.deadline, null);
});

test('units a group did not count and a low tier are added only to orders with no item yet', () => {
  const paid = { salePriceSynced: true, bgPaidAmount: 100, units: 4 };
  const short = { orderIds: [1], unitsShort: 1, detail: 'one short', since: null };
  assert.deepEqual(brief([o(1, paid)], { groupShorts: [short, { orderIds: [1], key: 'tier:9', amountCents: 500, detail: 'low tier', since: ago(3) }] }), [['order:1:short', 'short_paid', 2500]]);
  assert.deepEqual(brief([o(1)], { groupShorts: [short] }), [['order:1:unpaid', 'never_paid', 10000]]);
});

test('a person who pays is not named', () => {
  const [i] = run([o(1, { paidBy: 'Pat Example', buyerId: null, buyerName: null })]);
  assert.equal(i.group, 'Paid by a person');
  assert.ok(!JSON.stringify(i).includes('Pat'));
});

test('closing covers the amount closed, under either key of the order; more missing later opens it again', () => {
  const [short] = run([o(1, { bgPaidAmount: 70 })]);
  const closed = (itemKey: string, closedAmountCents: number | null) => new Map([[itemKey, { itemKey, closedAs: 'settled', closedAmountCents }]]);
  assert.ok(closureFor(short, closed('order:1:short', 3000)));
  assert.ok(closureFor(short, closed('order:1:unpaid', 10000)));
  assert.equal(closureFor(short, closed('order:1:short', 1000)), null);
  assert.equal(closureFor(short, closed('order:11:short', 9000)), null);
});

test('the report adds up by reason and group', () => {
  const r = moneyReport(run([o(1), o(2, { buyerName: 'Group B' }), o(3, { bgPaidAmount: 70 }), o(4, { returns: [ret(5)] })]));
  assert.equal(r.total.cents, r.byReason.reduce((s, x) => s + x.total.cents, 0));
  for (const x of r.byReason) assert.equal(x.total.cents, x.groups.reduce((s, g) => s + g.cell.cents, 0));
  assert.deepEqual(r.byReason.map(x => [x.reason, x.groups.map(g => g.group)]), [['short_paid', ['Group A']], ['never_paid', ['Group A', 'Group B']], ['refund', ['Acme']]]);
});
