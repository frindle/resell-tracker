import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyActionOrders, paidShortBy, FINAL_SHORT_SHOWN_DAYS, type ActionOrder } from './orderActions.ts';
import { buildActionLines, ACTION_ITEMS_PER_GROUP } from './orderActionLines.ts';
import { buildDigestLines, MAX_LINES, lineLooksPrivate, type DigestCounts } from './digestLines.ts';

const NOW = new Date(2026, 5, 20, 12, 0, 0);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86400000);

const base: ActionOrder = {
  id: 1, orderNumber: 'X-1', platform: 'Acme', buyerId: 7, buyerName: 'Group A', orderDate: daysAgo(10), cost: 50, salePrice: 80,
  salePriceSynced: false, bgExpectedPayout: null, bgPaidAmount: null, bgShortPaid: null, bgPaidAt: null, bgCredited: false, bfmrStatus: null,
  buyerMismatch: false, overdueAt: null, lost: false, locked: false, cancelled: false, trackingNumbers: null,
  trackingSubmittedToBg: false, blockedAddressPattern: null, belowCostAlert: null, bfmrRejectedItems: null, staleOpenReturn: false, delivery: null,
};
const o = (id: number, over: Partial<ActionOrder>): ActionOrder => ({ ...base, id, ...over });
const none = new Map<number, number>();

test('a healthy order is not listed', () => {
  const g = classifyActionOrders([base, o(2, { salePriceSynced: true, bgPaidAmount: 80 })], none, NOW);
  assert.deepEqual([g.dispute.length, g.manual.length, g.review.length], [0, 0, 0]);
});

test('paid below expected (beyond a few cents) is a review item, not yet a dispute', () => {
  const g = classifyActionOrders([o(1, { bgPaidAmount: 70, bgExpectedPayout: 80 }), o(2, { bgPaidAmount: 79.97, bgExpectedPayout: 80 })], none, NOW);
  assert.equal(g.dispute.length, 0);
  assert.equal(g.review.length, 1);
  assert.deepEqual([g.review[0].orderId, g.review[0].code, g.review[0].amount], [1, 'paid_below_expected', 10]);
  assert.equal(paidShortBy({ bgPaidAmount: 80, bgExpectedPayout: 80, salePrice: 80, salePriceSynced: false }), 0);
});

test('buyer mismatch, open deposit shortfall and overdue payment are disputes', () => {
  const g = classifyActionOrders([
    o(1, { buyerMismatch: true }),
    o(2, {}),
    o(3, { overdueAt: daysAgo(4) }),
    o(4, { overdueAt: daysAgo(4), bgCredited: true }),
    o(5, { overdueAt: new Date(NOW.getTime() + 86400000) }),
  ], new Map([[2, 1250]]), NOW);
  assert.deepEqual(g.dispute.map(i => [i.orderId, i.code]).sort(), [[1, 'buyer_mismatch'], [2, 'deposit_short'], [3, 'overdue']]);
  assert.equal(g.dispute.find(i => i.orderId === 2)!.amount, 12.5);
});

test('a deposit gap on an order the group paid in full and credited is not a dispute; a short payment still is', () => {
  const paid = { bgPaidAmount: 80, bgExpectedPayout: 80, bgCredited: true };
  const g = classifyActionOrders([o(1, paid), o(2, { ...paid, bgPaidAmount: 50 }), o(3, { bgCredited: true })], new Map([[1, 4000], [2, 3000], [3, 3000]]), NOW);
  assert.deepEqual(g.dispute.map(i => [i.orderId, i.code]).sort(), [[2, 'deposit_short'], [3, 'deposit_short']]);
});

test('a claim payout settles the order: a deposit gap on it is not a dispute', () => {
  const claim = { bgExpectedPayout: 80, bgClaimPaidAmount: 75, bgPaidAt: daysAgo(5) };
  const g = classifyActionOrders([o(1, claim), o(2, { bgExpectedPayout: 80, bgPaidAmount: 50 })], new Map([[1, 500], [2, 3000]]), NOW);
  assert.deepEqual(g.dispute.map(i => [i.orderId, i.code]), [[2, 'deposit_short']]);
  assert.ok(!g.review.some(i => i.orderId === 1));
});

test('a final short pay is a review item for FINAL_SHORT_SHOWN_DAYS after the payment, then dropped', () => {
  const short = { bgPaidAmount: 60, bgExpectedPayout: 80, bgCredited: true, bgShortPaid: 20 };
  const g = classifyActionOrders([o(1, { ...short, bgPaidAt: daysAgo(FINAL_SHORT_SHOWN_DAYS - 2) }), o(2, { ...short, bgPaidAt: daysAgo(FINAL_SHORT_SHOWN_DAYS + 2) }), o(3, { bgPaidAmount: 60, bgExpectedPayout: 80, bgPaidAt: daysAgo(30) })], none, NOW);
  assert.deepEqual(g.review.map(i => i.orderId).sort(), [1, 3]);
});

test('a final short pay is not also a deposit_short dispute, past or inside its review week', () => {
  const short = { bgPaidAmount: 60, bgExpectedPayout: 102, bgCredited: true, bgShortPaid: 42 };
  const g = classifyActionOrders([o(1, { ...short, bgPaidAt: daysAgo(FINAL_SHORT_SHOWN_DAYS + 10) }), o(2, { ...short, bgPaidAt: daysAgo(2) })], new Map([[1, 4200], [2, 4200]]), NOW);
  assert.deepEqual(g.dispute, []);
  assert.deepEqual(g.review.map(i => [i.orderId, i.code]), [[2, 'paid_below_expected']]);
});

test('delivered and not credited after the wait is a dispute; a fresh delivery is not', () => {
  const late = { state: 'delivered' as const, daysSinceDelivered: 9, lateReceipt: true };
  const g = classifyActionOrders([o(1, { delivery: late }), o(2, { delivery: { ...late, daysSinceDelivered: 4 } }), o(3, { delivery: late, bgCredited: true })], none, NOW);
  assert.deepEqual(g.dispute.map(i => [i.orderId, i.code, i.ageDays]), [[1, 'delivered_not_credited', 9]]);
});

test('manual handling: stuck tracking, carrier exception, shipped with no group', () => {
  const g = classifyActionOrders([
    o(1, { buyerName: 'BuyingGroup', trackingNumbers: 'T1' }),
    o(2, { buyerName: 'BuyingGroup', trackingNumbers: 'T2', orderDate: daysAgo(1) }),
    o(3, { delivery: { state: 'exception', daysSinceDelivered: null, lateReceipt: false } }),
    o(5, { buyerId: null, buyerName: null, trackingNumbers: 'T5' }),
    o(6, { buyerName: 'BuyingGroup', trackingNumbers: 'T6', trackingSubmittedToBg: true }),
  ], none, NOW);
  assert.deepEqual(g.manual.map(i => [i.orderId, i.code]), [[1, 'tracking_not_uploaded'], [3, 'delivery_exception'], [5, 'no_buyer']]);
  assert.equal(g.dispute.length, 0);
});

test('bg_damaged: an open damaged task is manual; a cancelled, lost or unflagged order is not', () => {
  const g = classifyActionOrders([
    o(1, { bgDamagedOpen: true }),
    o(2, { bgDamagedOpen: false }),
    o(3, { bgDamagedOpen: true, cancelled: true }),
    o(4, { bgDamagedOpen: true, lost: true }),
    o(5, {}),
  ], none, NOW);
  assert.deepEqual(g.manual.map(i => [i.orderId, i.code, i.reason, i.action, i.amount]), [[1, 'bg_damaged', 'the group flagged the item damaged', 'check the ticket in the group app', 80]]);
  assert.equal(g.dispute.length + g.review.length, 0);
});

test('bg_damaged: the digest line counts it with its label', () => {
  const g = classifyActionOrders([o(1, { bgDamagedOpen: true }), o(2, { bgDamagedOpen: true })], none, NOW);
  const [line] = buildActionLines(g);
  assert.match(line, /^ALERT 2 orders need handling by hand \(damaged at the group\), oldest 10 days\. Biggest: #1 /);
  assert.equal(lineLooksPrivate(line), false);
});

test('review: below-cost alert, rejected items, stale return', () => {
  const g = classifyActionOrders([o(1, { belowCostAlert: 'x' }), o(2, { bfmrRejectedItems: '[{"name":"a","reason":"b"}]' }), o(3, { bfmrRejectedItems: '[]' }), o(4, { staleOpenReturn: true })], none, NOW);
  assert.deepEqual(g.review.map(i => i.code).sort(), ['below_cost', 'rejected_items', 'stale_return']);
});

test('an order lands once, in its highest group, and cancelled or lost-and-paid ones are skipped', () => {
  const g = classifyActionOrders([
    o(1, { buyerMismatch: true, belowCostAlert: 'x' }),
    o(2, { cancelled: true, buyerMismatch: true }),
  ], none, NOW);
  assert.equal(g.dispute.length + g.manual.length + g.review.length, 1);
  assert.equal(g.dispute[0].orderId, 1);
});

test('each group is sorted by money at stake, then age', () => {
  const g = classifyActionOrders([
    o(1, { buyerMismatch: true, salePrice: 20 }), o(2, { buyerMismatch: true, salePrice: 90 }), o(3, { buyerMismatch: true, salePrice: 90, orderDate: daysAgo(30) }),
  ], none, NOW);
  assert.deepEqual(g.dispute.map(i => i.orderId), [3, 2, 1]);
});

test('partly paid: not an item while the rest is not yet due, overdue (for the remainder) after, short only with no due date', () => {
  const part = { salePrice: 320, bgPaidAmount: 160, bgPaidAt: daysAgo(1) };
  const g = classifyActionOrders([
    o(1, { ...part, overdueAt: daysAgo(-5) }),
    o(2, { ...part, overdueAt: NOW }),
    o(3, { ...part, overdueAt: daysAgo(1) }),
    o(4, { ...part, overdueAt: null }),
    o(5, { salePrice: 320, bgPaidAmount: 320, overdueAt: daysAgo(1) }),
  ], none, NOW);
  assert.deepEqual(g.dispute.map(i => [i.orderId, i.code, i.amount]), [[3, 'overdue', 160]]);
  assert.deepEqual(g.review.map(i => [i.orderId, i.code, i.amount]), [[4, 'paid_below_expected', 160]]);
  assert.equal(g.manual.length, 0);
});

test('an old partly paid order stays listed once overdue', () => {
  const g = classifyActionOrders([o(1, { orderDate: daysAgo(400), salePrice: 320, bgPaidAmount: 160, overdueAt: daysAgo(30) })], none, NOW);
  assert.deepEqual(g.dispute.map(i => [i.code, i.amount]), [['overdue', 160]]);
});

test('very old orders drop out unless money is still short', () => {
  const g = classifyActionOrders([o(1, { orderDate: daysAgo(400), buyerMismatch: true }), o(2, { orderDate: daysAgo(400), bgPaidAmount: 1, bgExpectedPayout: 5 })], none, NOW);
  assert.deepEqual(g.review.map(i => i.orderId), [2]);
  assert.equal(g.dispute.length, 0);
});

test('lines: one per group with counts, ids, ages, "and N more" and the page; no amounts', () => {
  const many = Array.from({ length: 13 }, (_, i) => o(i + 1, { buyerMismatch: true, salePrice: 100 - i }));
  const g = classifyActionOrders([...many, o(50, { buyerId: null, buyerName: null, trackingNumbers: 'T' }), o(51, { belowCostAlert: 'x' })], none, NOW);
  const lines = buildActionLines(g);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^ALERT 13 orders in dispute with the group \(wrong group paid\), oldest 10 days\. Biggest: #1 \(Acme Group A, 10d\), #2/);
  assert.match(lines[1], /^ALERT Also: #/);
  assert.match(lines[1], / and 3 more\. \/orders\?status=partial,overdue$/);
  assert.equal(lines.slice(0, 2).join('').split('#').length - 1, ACTION_ITEMS_PER_GROUP);
  assert.equal(lines[2], 'ALERT 1 order needs handling by hand (no group), oldest 10 days. Biggest: #50 (Acme, 10d). /orders?status=needs_info');
  assert.match(lines[3], /^Needs a look: 1 order \(below cost\)\./);
  for (const l of lines) { assert.equal(lineLooksPrivate(l), false, l); assert.ok(Array.from(l).length <= 200); }
});

test('lines: a group name the queue would refuse loses the names, not the counts', () => {
  const g = classifyActionOrders([o(1, { buyerMismatch: true, buyerName: 'pay@example' })], none, NOW);
  const [line] = buildActionLines(g);
  assert.equal(lineLooksPrivate(line), false);
  assert.match(line, /^ALERT 1 order in dispute with the group \(wrong group paid\), oldest 10 days\./);
});

test('blocked and rule-ignored orders are in no group', () => {
  const g = classifyActionOrders([o(1, { blockedAddressPattern: 'r', buyerMismatch: true, buyerId: null, trackingNumbers: 'T' }), o(2, { ignoredByRule: true, buyerMismatch: true, belowCostAlert: 'x' })], none, NOW);
  assert.deepEqual([g.dispute.length, g.manual.length, g.review.length], [0, 0, 0]);
});

test('no action orders: no lines, digest unchanged', () => {
  const counts: DigestCounts = { ordersAdded: {}, addedWithoutCard: 0, syncRuns: 0, syncOrdersChanged: 0, cardsSubmitted: 0, waitingToShip: 0, pastShipBy: 0, unseenErrors: 0 };
  const g = classifyActionOrders([base], none, NOW);
  assert.deepEqual(buildDigestLines({ ...counts, actions: g }), buildDigestLines(counts));
});

test('digest: action lines go first, the total stays within the queue limit, and a dispute needs Penn', () => {
  const counts: DigestCounts = { ordersAdded: { Acme: 2 }, addedWithoutCard: 1, syncRuns: 3, syncOrdersChanged: 4, cardsSubmitted: 1, waitingToShip: 2, pastShipBy: 0, unseenErrors: 2 };
  const g = classifyActionOrders([o(1, { buyerMismatch: true }), o(2, { buyerId: null, buyerName: null, trackingNumbers: 'T' }), o(3, { belowCostAlert: 'x' })], none, NOW);
  const { lines, needsYou } = buildDigestLines({ ...counts, actions: g });
  assert.ok(lines[0].startsWith('ALERT 1 order in dispute with the group'));
  assert.ok(lines[1].startsWith('ALERT 1 order needs handling by hand'));
  assert.ok(lines[2].startsWith('Needs a look'));
  assert.equal(lines[3], '2 new orders (Acme); 1 new order with no card set; 3 syncs updated 4 orders; 1 gift card submitted to CardCenter; 2 waiting on tracking; 2 unread API errors.');
  assert.ok(lines.length <= MAX_LINES);
  assert.equal(needsYou, true);
  const review = buildDigestLines({ ...counts, actions: classifyActionOrders([o(3, { belowCostAlert: 'x' })], none, NOW) });
  assert.equal(review.needsYou, false);
});
