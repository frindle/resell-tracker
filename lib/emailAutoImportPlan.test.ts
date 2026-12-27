import test from 'node:test';
import assert from 'node:assert/strict';
import { planAutoImport, combinedBoxProblem, parseMissLine, heldSummary, needsAttention, trackingNudgeText, cancelAction, cancelNoteText, cancelWritesTotal, delayAction, addressUpdateBuyer, WAIT_FOR_ORDER_MS, type PlanContext } from './emailAutoImportPlan.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

const NOW = Date.parse('2026-11-15T20:00:00Z');

function email(over: Partial<ParsedEmailOrder>): ParsedEmailOrder {
  return {
    uid: 'm:x', messageId: '<x@test>', subject: 'Ordered', from: 'auto-confirm@amazon.com', date: '2026-11-15T19:00:00Z',
    platform: 'Amazon', kind: 'ordered', forwarded: false, orderNumber: '111-2223334-4445556', itemDescription: 'Widget',
    cost: 50, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: ['auto-confirm@amazon.com'], rawSnippet: '',
    ...over,
  };
}

function ctx(over: Partial<PlanContext> = {}): PlanContext {
  return {
    rules: [{ userId: 1, pattern: 'sam@orders.example.test' }, { userId: 2, pattern: 'kim@orders.example.test' }],
    onlyUserId: null,
    knownOrders: () => new Set(),
    shippingRules: () => [],
    now: NOW,
    ...over,
  };
}

test('an order email for one user is imported for that user', () => {
  const plan = planAutoImport([email({ uid: 'm:a' })], ctx());
  assert.equal(plan.held.length, 0);
  assert.deepEqual([...plan.users.keys()], [1]);
  const b = plan.users.get(1)!;
  assert.deepEqual(b.ids, ['m:a']);
  assert.equal(b.inputs[0].kind, 'ordered');
  assert.equal(b.inputs[0].cost, 50);
  assert.equal(b.inputs[0].cardId, '');
  assert.equal(b.noTotal, 0);
});

test('a Costco eGift delivery email is left to the eGift ingest: not imported, not held', () => {
  const row = email({ uid: 'm:g', platform: 'Costco', kind: 'other', orderNumber: '1234567890', recipients: ['nobody@else.example.test'] });
  Object.defineProperty(row, 'egiftDelivery', { value: { link: 'https://www.memberedelivery.com/?login=x', orderNumber: '1234567890', recipient: null }, enumerable: false });
  const asOrder = email({ uid: 'm:h', platform: 'Costco', kind: 'ordered', orderNumber: '1234567891' });
  Object.defineProperty(asOrder, 'egiftDelivery', { value: { link: 'https://www.memberedelivery.com/?login=y', orderNumber: '1234567891', recipient: null }, enumerable: false });
  const plan = planAutoImport([row, asOrder], ctx());
  assert.equal(plan.held.length, 0);
  assert.equal(plan.users.size, 0);
});

test('emails go to the user their address belongs to', () => {
  const plan = planAutoImport([
    email({ uid: 'm:a' }),
    email({ uid: 'm:b', orderNumber: '222-0000000-0000000', recipients: ['kim@orders.example.test'] }),
  ], ctx());
  assert.deepEqual(plan.users.get(1)!.ids, ['m:a']);
  assert.deepEqual(plan.users.get(2)!.ids, ['m:b']);
});

test('unclaimed and doubly claimed emails wait for a person', () => {
  const plan = planAutoImport([
    email({ uid: 'm:a', recipients: ['someone@else.test'], senders: ['x@y.test'] }),
    email({ uid: 'm:b', recipients: ['sam@orders.example.test', 'kim@orders.example.test'] }),
  ], ctx());
  assert.equal(plan.users.size, 0);
  assert.deepEqual(plan.held.map(h => [h.id, h.reason, h.userId]), [['m:a', 'unassigned', null], ['m:b', 'ambiguous', null]]);
});

test('with one user every email is theirs', () => {
  const plan = planAutoImport([email({ uid: 'm:a', recipients: ['someone@else.test'] })], ctx({ onlyUserId: 1 }));
  assert.deepEqual(plan.users.get(1)!.ids, ['m:a']);
});

test('refunds, other mail, emails without an order number and early cancellations are left alone', () => {
  const plan = planAutoImport([
    email({ uid: 'm:c', kind: 'cancelled' }),
    email({ uid: 'm:r', kind: 'refund' }),
    email({ uid: 'm:o', kind: 'other' }),
    email({ uid: 'm:n', orderNumber: '' }),
  ], ctx());
  assert.equal(plan.users.size, 0);
  // A cancellation waits for its order like a shipping note does.
  assert.deepEqual(plan.held.map(h => [h.id, h.reason]), [['m:r', 'needs-review'], ['m:o', 'needs-review'], ['m:n', 'no-order-number'], ['m:c', 'waiting-for-order']]);
  assert.deepEqual(plan.cancels, []);
});

test('a cancellation for a known order, or one ordered in the same run, is a cancel', () => {
  const known = planAutoImport([email({ uid: 'm:c', kind: 'cancelled', cost: 0, cancel: { amount: 0, whole: true } })],
    ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.equal(known.held.length, 0);
  assert.equal(known.users.size, 0);
  assert.deepEqual(known.cancels, [{ id: 'm:c', userId: 1, platform: 'Amazon', order: '11122233344445556', amount: 0, whole: true, item: 'Widget', date: '2026-11-15T19:00:00Z' }]);

  const same = planAutoImport([email({ uid: 'm:o' }), email({ uid: 'm:c', kind: 'cancelled', cancel: { amount: 50, whole: false } })], ctx());
  assert.deepEqual(same.users.get(1)!.ids, ['m:o']);
  assert.equal(same.cancels[0].amount, 50);
});

test('cancelAction: whole orders only, never a locked one', () => {
  const o = { id: 7, cost: 898, cancelled: false, locked: false };
  assert.equal(cancelAction({ amount: 0, whole: true }, o), 'cancel');
  // Walmart says "Some items were canceled" for all of them; the amount decides.
  assert.equal(cancelAction({ amount: 898, whole: false }, o), 'cancel');
  assert.equal(cancelAction({ amount: 429, whole: false }, o), 'partial-cancel');
  assert.equal(cancelAction({ amount: 0, whole: false }, o), 'partial-cancel');
  assert.equal(cancelAction({ amount: 898, whole: false }, { ...o, cost: 0 }), 'partial-cancel');
  assert.equal(cancelAction({ amount: 0, whole: true }, { ...o, locked: true }), 'locked-order');
  assert.equal(cancelAction({ amount: 0, whole: true }, { ...o, cancelled: true, locked: true }), 'already-cancelled');
  assert.equal(cancelAction({ amount: 0, whole: true }, undefined), 'no-matching-order');
});

test('cancelNoteText: tracker ids and released units, no retailer order numbers', () => {
  const text = cancelNoteText([
    { platform: 'Amazon', orderId: 1025, wasCost: 1199.98, released: [{ group: 'BFMR', name: 'Console', quantity: 2 }] },
    { platform: 'Walmart', orderId: 1057, wasCost: null, released: [{ group: 'BigSky', name: 'Laptop', quantity: 2 }] },
  ]);
  assert.equal(text, [
    'Amazon cancelled order #1025 (was $1199.98): marked cancelled.',
    '  Released BFMR: 2× Console (still open on BFMR: reorder or cancel it there)',
    'Order #1057 was already cancelled: released what it still held.',
    '  Released BigSky: 2× Laptop',
  ].join('\n'));
  const bfmr = (b: { cancelled: number; left: string[] }) => cancelNoteText([{ platform: 'Amazon', orderId: 1, wasCost: 10, released: [{ group: 'BFMR', name: 'Console', quantity: 1 }], bfmr: b }]).split('\n')[1];
  assert.equal(bfmr({ cancelled: 1, left: [] }), '  Released BFMR: 1× Console (cancelled on BFMR too)');
  assert.equal(bfmr({ cancelled: 0, left: ['it is shipped on BFMR'] }), '  Released BFMR: 1× Console (left open on BFMR: it is shipped on BFMR. Cancel it there)');
  assert.equal(bfmr({ cancelled: 1, left: ['x', 'x'] }), '  Released BFMR: 1× Console (1 cancelled on BFMR, 2 left open: x)');
});

test('a shipping note waits for its order, then is flagged after two days', () => {
  const ship = { kind: 'shipped' as const, trackingNumbers: ['1Z999AA10123456784'], cost: 0 };
  const fresh = planAutoImport([email({ uid: 'm:s', ...ship })], ctx());
  assert.equal(fresh.users.size, 0);
  assert.equal(fresh.held[0].reason, 'waiting-for-order');
  assert.equal(needsAttention(fresh.held[0].reason), false);

  const old = planAutoImport([email({ uid: 'm:s', ...ship, date: new Date(NOW - WAIT_FOR_ORDER_MS - 1000).toISOString() })], ctx());
  assert.equal(old.held[0].reason, 'no-matching-order');
  assert.equal(needsAttention(old.held[0].reason), true);

  const undated = planAutoImport([email({ uid: 'm:s', ...ship, date: '' })], ctx());
  assert.equal(undated.held[0].reason, 'no-matching-order');
});

test('a shipping note imports when the order exists or its order email is in the same batch', () => {
  const ship = email({ uid: 'm:s', kind: 'shipped', cost: 0, trackingNumbers: ['1Z999AA10123456784'], orderNumber: '111 2223334 4445556' });
  const known = planAutoImport([ship], ctx({ knownOrders: uid => new Set(uid === 1 ? ['11122233344445556'] : []) }));
  assert.deepEqual(known.users.get(1)!.ids, ['m:s']);

  const same = planAutoImport([email({ uid: 'm:o' }), ship], ctx());
  assert.deepEqual(same.users.get(1)!.ids, ['m:o', 'm:s']);

  // Another user's order with that number does not count.
  const other = planAutoImport([ship], ctx({ knownOrders: uid => new Set(uid === 2 ? ['11122233344445556'] : []) }));
  assert.equal(other.held[0].reason, 'waiting-for-order');
});

test('buyer comes from the user\'s shipping rules; a confirmed store imports under its name; missing totals are counted', () => {
  const plan = planAutoImport([email({ uid: 'm:a', platform: 'Unknown', from: 'Shop Co <orders@mail.shopco.test>', cost: 0, shippingAddress: '100 Test St, Springfield ZZ 00001' })],
    ctx({ shippingRules: uid => (uid === 1 ? [{ pattern: '00001', buyerId: 7 }] : []), learnedMerchants: [{ domain: 'shopco.test', name: 'Shop Co' }] }));
  const b = plan.users.get(1)!;
  assert.equal(b.inputs[0].buyerId, '7');
  assert.equal(b.inputs[0].platform, 'Shop Co');
  assert.equal(b.noTotal, 1);
});

test('the first email from a store the tracker does not know waits for a person', () => {
  const plan = planAutoImport([email({ uid: 'm:n', platform: 'Unknown', from: 'Shop Co <orders@mail.shopco.test>' })], ctx());
  assert.equal(plan.users.size, 0);
  assert.deepEqual(plan.held, [{ id: 'm:n', userId: 1, platform: 'Unknown', kind: 'ordered', reason: 'new-store' }]);
  assert.ok(needsAttention('new-store'));
  assert.match(heldSummary(plan.held), /new store/);
});

test('a shipping email with no tracking number in it is noted for the tracking nudge', () => {
  const plan = planAutoImport([
    email({ uid: 'm:o' }),
    email({ uid: 'm:s', kind: 'shipped', trackingNumbers: [] }),
    email({ uid: 'm:t', kind: 'shipped', orderNumber: '111-0000000-0000001', trackingNumbers: ['1Z999AA10123456784'] }),
  ], ctx({ knownOrders: () => new Set(['11100000000000001']) }));
  assert.deepEqual(plan.shippedNoTracking, [{ id: 'm:s', userId: 1, platform: 'Amazon', order: '11122233344445556' }]);
  assert.equal(plan.users.get(1)!.ids.length, 3);
});

test('only a shipping or delivery email marks an order shipped: not an order confirmation or a delay notice', () => {
  const known = ctx({ knownOrders: () => new Set(['11122233344445556']) });
  const expected = { start: '2026-11-18', end: '2026-11-18' };
  const ordered = planAutoImport([email({ uid: 'm:o', expected })], known);
  assert.deepEqual(ordered.shipped, []);
  assert.equal(ordered.expected.length, 1);
  const delayed = planAutoImport([email({ uid: 'm:d', kind: 'delayed', expected })], known);
  assert.deepEqual(delayed.shipped, []);
  const shipped = planAutoImport([email({ uid: 'm:s', kind: 'shipped', trackingNumbers: ['1Z999AA10123456784'] })], known);
  assert.deepEqual(shipped.shipped, [{ userId: 1, platform: 'Amazon', order: '111-2223334-4445556', date: '2026-11-15T19:00:00Z' }]);
});

test('an undated shipping email does not mark the order shipped (its date is only when the cache read it)', () => {
  const known = ctx({ knownOrders: () => new Set(['11122233344445556']) });
  const undated = planAutoImport([email({ uid: 'm:u', kind: 'shipped', trackingNumbers: ['1Z999AA10123456784'], undated: true })], known);
  assert.deepEqual(undated.shipped, []);
});

test('log lines and alerts carry no order numbers, addresses or titles', () => {
  const plan = planAutoImport([email({ uid: 'm:c', kind: 'refund', shippingAddress: '100 Test St', itemDescription: 'Secret Widget' })], ctx());
  const line = parseMissLine(plan.held[0]);
  assert.equal(line, '[email-parse-miss] platform=Amazon kind=refund reason=needs-review user=1');
  const text = heldSummary([...plan.held, ...plan.held]);
  assert.match(text, /^2 order emails need a look/);
  assert.match(text, /2× Amazon refund/);
  for (const s of [line, text]) {
    assert.doesNotMatch(s, /111|Test St|Secret/);
  }
});

test('a PayPal receipt goes to the payments list, not to the import or the held list', () => {
  const receipt = { merchant: 'Example Store Inc', amount: 123.45, date: '2026-11-15', network: 'Visa', last4: '4242', txnId: 'ABCDE12345FGHIJ67', orderRef: '' };
  const plan = planAutoImport([email({ uid: 'm:p', kind: 'payment', platform: 'Unknown', from: 'service@paypal.example.com', orderNumber: '', payment: receipt })], ctx());
  assert.deepEqual(plan.payments, [{ id: 'm:p', userId: 1, receipt, date: '2026-11-15T19:00:00Z' }]);
  assert.equal(plan.users.size, 0);
  assert.deepEqual(plan.held, []);
});

test('a PayPal receipt nobody claims is held as unassigned like any other email', () => {
  const receipt = { merchant: 'Example Store Inc', amount: 5, date: '', network: null, last4: null, txnId: 'ABCDE12345FGHIJ67', orderRef: '' };
  const plan = planAutoImport([email({ uid: 'm:p', kind: 'payment', platform: 'Unknown', recipients: ['nobody@orders.example.test'], senders: [], payment: receipt })], ctx());
  assert.equal(plan.payments.length, 0);
  assert.equal(plan.held[0].reason, 'unassigned');
});

test('a payment-kind email with no receipt data still waits for a person', () => {
  const plan = planAutoImport([email({ uid: 'm:p', kind: 'payment', platform: 'Unknown', orderNumber: '' })], ctx());
  assert.equal(plan.payments.length, 0);
  assert.equal(plan.held[0].reason, 'needs-review');
});

test('tracking nudge: Amazon points at Track package, other stores at the order page', () => {
  assert.equal(trackingNudgeText([{ platform: 'Amazon' }, { platform: 'Amazon' }, { platform: 'Lenovo' }]),
    "2 Amazon orders shipped. Amazon's email has no tracking number: open the order on Amazon (Track package) and add it.\n"
    + '1 Lenovo order shipped, but the email had no tracking number. Check the order page.');
});

test('a shipment email covering several orders imports each order with its own tracking', () => {
  const known = new Set(['11100000010000001', '11100000020000002']);
  const plan = planAutoImport([email({
    uid: 'm:multi', kind: 'shipped', orderNumber: '111-0000001-0000001', itemDescription: 'Electronics (1 items)', cost: 0,
    extraOrders: [{ orderNumber: '111-0000002-0000002', itemDescription: 'Toys (2 items)', trackingNumbers: ['TBA000000000001'] }],
  })], ctx({ knownOrders: () => known }));
  const b = plan.users.get(1)!;
  assert.deepEqual(b.ids, ['m:multi']);
  assert.deepEqual(b.inputs.map(i => [i.orderNumber, i.itemDescription, i.trackingNumbers]), [
    ['111-0000001-0000001', 'Electronics (1 items)', []],
    ['111-0000002-0000002', 'Toys (2 items)', ['TBA000000000001']],
  ]);
});

test('a combined box hands over its orders and item count, and a wrong count is reported', () => {
  const plan = planAutoImport([email({
    uid: 'm:multi', kind: 'shipped', orderNumber: '111-0000001-0000001', boxUnits: 5,
    extraOrders: [{ orderNumber: '111-0000002-0000002', itemDescription: '', trackingNumbers: [] }],
  })], ctx({ knownOrders: () => new Set(['11100000010000001', '11100000020000002']) }));
  assert.deepEqual(plan.combined, [{ userId: 1, orders: ['11100000010000001', '11100000020000002'], units: 5 }]);
  assert.equal(combinedBoxProblem(5, [{ id: 1, units: 2 }, { id: 2, units: 3 }]), null);
  assert.match(combinedBoxProblem(6, [{ id: 1, units: 2 }, { id: 2, units: 3 }])!, /#1 \(2\) and #2 \(3\), which add up to 5\. Check each/);
  assert.match(combinedBoxProblem(4, [{ id: 1, units: 2 }, { id: 2, units: 3 }])!, /Unless the rest ships separately/);
});

test('a multi-order shipment waits when any of its orders is not in the tracker yet', () => {
  const plan = planAutoImport([email({
    uid: 'm:multi', kind: 'shipped', orderNumber: '111-0000001-0000001',
    extraOrders: [{ orderNumber: '111-0000002-0000002', itemDescription: '', trackingNumbers: [] }],
  })], ctx({ knownOrders: () => new Set(['11100000010000001']) }));
  assert.equal(plan.users.size, 0);
  assert.deepEqual(plan.held.map(h => h.reason), ['waiting-for-order']);
});

test('a cancellation carries the item the email names', () => {
  const plan = planAutoImport([email({ uid: 'm:c', kind: 'cancelled', itemDescription: 'Acme Laptop (+1 more)', cancel: { amount: 10, whole: true } })],
    ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.equal(plan.cancels[0].item, 'Acme Laptop (+1 more)');
});

test('a BuyingGroup receipt email is a receipt, not an import, hold or cancel', () => {
  const plan = planAutoImport([email({ uid: 'm:r', platform: 'BuyingGroup', kind: 'other', orderNumber: '', recipients: [], bgReceipt: { receiptId: 'R-1', trackingNumbers: ['1Z000000000000001'] } })], ctx());
  assert.deepEqual(plan.receipts, [{ id: 'm:r', receiptId: 'R-1', trackingNumbers: ['1Z000000000000001'] }]);
  assert.equal(plan.users.size, 0);
  assert.equal(plan.held.length, 0);
  assert.equal(plan.cancels.length, 0);
});

test('Amazon order and shipping emails become visit hints; delivered and cancelled do not', () => {
  const link = 'https://www.amazon.com/gp/your-account/order-details?orderID=111-2223334-4445556';
  const plan = planAutoImport([
    email({ uid: 'm:a', orderLink: link }),
    email({ uid: 'm:b', kind: 'shipped', orderNumber: '111-2223334-4445557' }),
    email({ uid: 'm:c', kind: 'delivered', orderNumber: '111-2223334-4445558' }),
    email({ uid: 'm:d', platform: 'Walmart', orderNumber: '200000000000001', senders: ['help@walmart.com'], from: 'help@walmart.com' }),
  ], ctx({ knownOrders: () => new Set(['11122233344445557', '11122233344445558']) }));
  assert.deepEqual(plan.amazonVisits, [
    { userId: 1, order: '111-2223334-4445556', kind: 'ordered', link },
    { userId: 1, order: '111-2223334-4445557', kind: 'shipped' },
  ]);
});

test('a BuyingGroup price-change notice goes to its user as a price change, never imported', () => {
  const change = { commitmentId: 'CM-1000000001', price: 599, commission: 2, when: 'Nov. 23, 2026, 4 a.m.', effectiveAt: '2026-11-23T04:00:00.000Z' };
  const bg = { platform: 'BuyingGroup' as const, kind: 'other' as const, orderNumber: '', from: 'support@buyinggroup.example.test', senders: ['support@buyinggroup.example.test'] };
  const plan = planAutoImport([
    email({ uid: 'm:p', ...bg, recipients: ['kim@orders.example.test'], bgPriceChange: change }),
    email({ uid: 'm:q', ...bg, recipients: ['nobody@orders.example.test'], bgPriceChange: change }),
  ], ctx());
  assert.deepEqual(plan.priceChanges, [{ id: 'm:p', userId: 2, date: '2026-11-15T19:00:00Z', ...change }]);
  assert.deepEqual(plan.held.map(h => [h.id, h.reason]), [['m:q', 'unassigned']]);
  assert.equal(plan.users.size, 0);
});

test('a BuyingGroup notice to an unrouted address goes to the one user holding its commitment', () => {
  const change = { commitmentId: 'CM-1000000001', price: 599, commission: 2, when: 'Nov. 23, 2026, 4 a.m.', effectiveAt: '2026-11-23T04:00:00.000Z' };
  const shared = { ...change, commitmentId: 'CM-1000000002' };
  const expiry = { originalId: null, originalQuantity: null, expiredId: 'CM-1000000003', expiredQuantity: 1 };
  const bg = { platform: 'BuyingGroup' as const, kind: 'other' as const, orderNumber: '', from: 'support@buyinggroup.example.test', senders: ['support@buyinggroup.example.test'], recipients: ['me@personal.example.test'] };
  const owners: Record<string, number[]> = { 'CM-1000000001': [1], 'CM-1000000002': [1, 2], 'CM-1000000003': [2] };
  const plan = planAutoImport([
    email({ uid: 'm:p', ...bg, bgPriceChange: change }),
    email({ uid: 'm:s', ...bg, bgPriceChange: shared }),
    email({ uid: 'm:e', ...bg, bgExpiry: expiry }),
    email({ uid: 'm:o', ...bg, kind: 'ordered', orderNumber: '111-2223334-4445556' }),
  ], ctx({ commitmentOwners: id => owners[id] ?? [] }));
  assert.deepEqual(plan.priceChanges.map(c => [c.id, c.userId]), [['m:p', 1]]);
  assert.deepEqual(plan.expiries.map(e => [e.id, e.userId]), [['m:e', 2]]);
  // Two users hold it: still unassigned. Not a notice: the commitment lookup never applies.
  assert.deepEqual(plan.held.map(h => [h.id, h.reason]), [['m:s', 'unassigned'], ['m:o', 'unassigned']]);
});

test('cancelNoteText: BG lines follow the released lines; a partial cancel says the cost is unchanged', () => {
  const whole = cancelNoteText([{ platform: 'Amazon', orderId: 4, wasCost: 60, released: [{ group: 'BuyingGroup', name: 'Kettle', quantity: 2 }], groupLines: ['BG: would reduce Kettle 5 → 3 (setting off)'] }]);
  assert.match(whole, /Released BuyingGroup: 2× Kettle\n {2}BG: would reduce Kettle 5 → 3 \(setting off\)/);
  const partial = cancelNoteText([{ platform: 'Amazon', orderId: 4, wasCost: null, released: [{ group: 'BFMR', name: 'Kettle', quantity: 2 }], partial: { units: 2, item: 'Kettle' }, groupLines: ['BFMR: left open (x). Cancel it there if needed'] }]);
  assert.match(partial, /partial cancel on order #4: 2× Kettle released\. The order's cost is unchanged/);
  assert.doesNotMatch(partial, /still open on BFMR/);
});

test('heldSummary words a partial cancel whose links were already reduced', () => {
  assert.match(heldSummary([{ id: 'a', userId: 1, platform: 'Amazon', kind: 'cancelled', reason: 'partial-cancel-applied' }]), /links are reduced, fix the order cost/);
});

test('an undated email is flagged at once even though its date (the read time) is fresh', () => {
  const plan = planAutoImport([email({ uid: 'm:s', kind: 'shipped', cost: 0, undated: true, date: new Date(NOW - 1000).toISOString() })], ctx());
  assert.equal(plan.held[0].reason, 'no-matching-order');
  // The same email with a real, fresh date still waits.
  const dated = planAutoImport([email({ uid: 'm:s', kind: 'shipped', cost: 0, date: new Date(NOW - 1000).toISOString() })], ctx());
  assert.equal(dated.held[0].reason, 'waiting-for-order');
});

test('the order total is written to an already-cancelled order only when the cancel covers all of it', () => {
  assert.equal(cancelWritesTotal({ amount: 898, whole: true }, { cost: 0 }), true);
  assert.equal(cancelWritesTotal({ amount: 898, whole: false }, { cost: 898 }), true);
  assert.equal(cancelWritesTotal({ amount: 897.5, whole: false }, { cost: 898 }), true);
  assert.equal(cancelWritesTotal({ amount: 429, whole: false }, { cost: 898 }), false);
  // A cancelled order's cost is zero: a partial amount must not pass as "covers it".
  assert.equal(cancelWritesTotal({ amount: 429, whole: false }, { cost: 0 }), false);
  assert.equal(cancelWritesTotal({ amount: 0, whole: true }, { cost: 898 }), false);
});

test('a delay notice is handled only when its order exists', () => {
  assert.equal(delayAction(undefined), 'no-order');
  assert.equal(delayAction({ cancelled: false, locked: false }), 'note');
  assert.equal(delayAction({ cancelled: true, locked: false }), 'skip');
  assert.equal(delayAction({ cancelled: false, locked: true }), 'skip');
});

test('an email with no Date reaches the cancel plan without one (its read time is not a date)', () => {
  const plan = planAutoImport([email({ uid: 'm:c', subject: 'Canceled: Widget', kind: 'cancelled', undated: true, cancel: { amount: 5, whole: false }, itemDescription: 'Widget' })], ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.equal(plan.cancels[0]?.date, undefined);
});

test('an undeliverable Amazon cancel is a cancel (not held for review) and carries its marker; the note says undeliverable', () => {
  const known = ctx({ knownOrders: () => new Set(['11122233344445556']) });
  const und = email({ uid: 'm:u', kind: 'cancelled', subject: 'Undeliverable: "Widget"', cancel: { amount: 0, whole: false, undeliverable: true } });
  const refund = email({ uid: 'm:r', kind: 'cancelled', subject: 'Refund issued for Widget', cancel: { amount: 20.58, whole: false, undeliverable: true } });
  const plan = planAutoImport([und, refund], known);
  assert.deepEqual(plan.held, []);
  assert.deepEqual(plan.cancels.map(c => [c.id, c.amount, c.undeliverable, c.item]), [['m:u', 0, true, 'Widget'], ['m:r', 20.58, true, 'Widget']]);
  // A refund-sized amount covers a single-item order's cost.
  assert.equal(cancelAction(plan.cancels[1], { id: 7, cost: 20.58, cancelled: false, locked: false }), 'cancel');
  const text = cancelNoteText([{ platform: 'Amazon', orderId: 7, wasCost: 20.58, released: [], undeliverable: true }]);
  assert.equal(text, 'Amazon package undeliverable, cancelled order #7 (was $20.58): marked cancelled.');
});

import { actionNeededText, splitActed, ACTED_HOLD_REASONS } from './emailAutoImportPlan.ts';

test('an action-needed email is held, never a cancel or an import, and is listed for its push', () => {
  const plan = planAutoImport([
    email({ uid: 'm:q', kind: 'action-needed', subject: 'Action needed: keep or cancel your order', cost: 40, action: { deadline: 'by Dec 6' } }),
  ], ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.deepEqual(plan.held.map(h => [h.id, h.reason, h.userId, h.kind]), [['m:q', 'action-needed', 1, 'action-needed']]);
  assert.deepEqual(plan.actionNeeded, [{ id: 'm:q', userId: 1, platform: 'Amazon', order: '11122233344445556', deadline: 'by Dec 6' }]);
  assert.equal(plan.cancels.length, 0);
  assert.equal(plan.users.size, 0);
  assert.equal(needsAttention('action-needed'), true);
  assert.match(heldSummary(plan.held), /Amazon action-needed: the store needs an answer/);
  // An email no user claims is held for the plain alert, never a priority push to everyone.
  const lost = planAutoImport([email({ uid: 'm:l', kind: 'action-needed', recipients: ['x@else.test'], senders: ['x@y.test'] })], ctx());
  assert.deepEqual(lost.actionNeeded, []);
  assert.deepEqual(lost.held.map(h => [h.id, h.userId, h.reason]), [['m:l', null, 'unassigned']]);
});

test('actionNeededText: store, tracker order id and item when matched, deadline when given, no retailer order number', () => {
  const t = actionNeededText({ platform: 'Amazon', deadline: 'by Dec 6' }, { id: 1025, item: 'Acme Desk Lamp' });
  assert.equal(t, 'Amazon needs an answer about order #1025 (Acme Desk Lamp). Deadline: by Dec 6. Answer the store. The tracker did not change the order.');
  const bare = actionNeededText({ platform: 'Unknown', deadline: '' });
  assert.equal(bare, 'A store needs an answer. Answer the store. The tracker did not change the order.');
  assert.ok(!/111-|\$/.test(t));
});

test('a cancel email not applied is held as needs-review, never a cancel, and listed for the report', () => {
  const plan = planAutoImport([
    email({ uid: 'm:u', kind: 'cancelled', orderNumber: '111-9998887-7776665', subject: 'Need to cancel your order?', rawSnippet: 'use the link to cancel', cancel: { amount: 40, whole: false, confirmed: false } }),
    email({ uid: 'm:ok', kind: 'cancelled', cancel: { amount: 0, whole: true } }),
  ], ctx({ knownOrders: () => new Set(['11122233344445556', '11199988877776665']) }));
  assert.deepEqual(plan.held.map(h => [h.id, h.reason, h.kind]), [['m:u', 'needs-review', 'cancelled']]);
  assert.deepEqual(plan.cancels.map(c => c.id), ['m:ok']);
  assert.deepEqual(plan.unconfirmedCancels.map(u => [u.id, u.platform, u.subject]), [['m:u', 'Amazon', 'Need to cancel your order?']]);
  assert.deepEqual(plan.resolvedCancels, []);
});

test('a held cancel email for an order another email in the batch clearly cancels is settled (superseded), not held', () => {
  const plan = planAutoImport([
    email({ uid: 'm:u', kind: 'cancelled', subject: 'Cancellation update', cancel: { amount: 0, whole: true, confirmed: false } }),
    email({ uid: 'm:ok', kind: 'cancelled', cancel: { amount: 0, whole: true } }),
  ], ctx({ knownOrders: () => new Set(['11122233344445556']) }));
  assert.deepEqual(plan.held, []);
  assert.deepEqual(plan.cancels.map(c => c.id), ['m:ok']);
  assert.deepEqual(plan.resolvedCancels.map(r => [r.id, r.userId, r.order, r.outcome]), [['m:u', 1, '11122233344445556', 'superseded']]);
  assert.deepEqual(plan.unconfirmedCancels, []);
});

test('a held whole-order cancel is applied by a refund of the order\'s full total; a smaller refund, some items only or a doubting email are not', () => {
  const W = '2000123456789';
  const wm = { platform: 'Walmart' as const, from: 'help@walmart.com', senders: ['help@walmart.com'], orderNumber: W };
  const held = (over: object = {}) => email({ ...wm, uid: 'h', kind: 'cancelled', date: '2026-11-14T12:00:00Z', cancel: { amount: 0, whole: false, confirmed: false, ...over } });
  const refund = (amount: number) => email({ ...wm, uid: 'r', kind: 'refund', date: '2026-11-15T12:00:00Z', refund: { reason: 'unknown', amount, whole: false } });
  const c = ctx({ knownOrders: () => new Set([W]), orderEvidence: (uid, order) => (uid === 1 && order === W ? { cost: 40, cancelled: false, deliveredAt: null, shippedAt: null } : undefined) });
  const full = planAutoImport([held(), refund(40)], c);
  assert.deepEqual(full.resolvedCancels.map(r => [r.id, r.outcome]), [['h', 'apply']]);
  assert.deepEqual(full.cancels.map(x => [x.id, x.whole, x.amount]), [['h', true, 40]]);
  assert.ok(!full.held.some(h => h.id === 'h'));
  for (const [name, emails] of [
    ['a refund below the total', [held(), refund(25)]],
    ['some items only', [held({ partial: true }), refund(40)]],
    ['a doubting email', [held({ doubt: true }), refund(40)]],
  ] as const) {
    const p = planAutoImport([...emails], c);
    assert.deepEqual(p.resolvedCancels, [], name);
    assert.ok(!p.cancels.some(x => x.id === 'h'), name);
    assert.ok(p.held.some(h => h.id === 'h' && h.reason === 'needs-review'), name);
  }
});

test('held no-reason Walmart refunds that add up to the order\'s full total cancel it; a partial refund or an order with a return does not', () => {
  const W = '2000123456789';
  const wm = { platform: 'Walmart' as const, from: 'help@walmart.com', senders: ['help@walmart.com'], orderNumber: W };
  const refund = (uid: string, amount: number) => email({ ...wm, uid, kind: 'refund', refund: { reason: 'unknown', amount, whole: false } });
  const c = (hasReturn = false) => ctx({ knownOrders: () => new Set([W]), refundFacts: (uid, order) => (uid === 1 && order === W ? { cost: 40.01, hasReturn } : undefined) });
  const full = planAutoImport([refund('a', 25), refund('b', 15)], c());
  assert.deepEqual(full.cancels.map(x => [x.id, x.order, x.whole, x.amount, x.refund]), [['a', W, true, 40, true]]);
  assert.ok(!full.held.some(h => h.id === 'a') && !full.refundChecks.some(r => r.id === 'a'));
  assert.ok(full.held.some(h => h.id === 'b'));
  for (const [name, plan] of [['a partial refund', planAutoImport([refund('a', 25)], c())], ['a return on file', planAutoImport([refund('a', 25), refund('b', 15)], c(true))]] as const) {
    assert.deepEqual(plan.cancels, [], name);
    assert.ok(plan.held.some(h => h.id === 'a') && plan.refundChecks.some(r => r.id === 'a'), name);
  }
});

test('a partial cancel is item-level: cancelAction never cancels the whole order for it, whatever the amount', () => {
  const o = { id: 7, cancelled: false, cost: 40, locked: false };
  assert.equal(cancelAction({ amount: 40, whole: false, partial: true }, o), 'partial-cancel');
  assert.equal(cancelAction({ amount: 0, whole: true, partial: true }, o), 'partial-cancel');
  assert.equal(cancelAction({ amount: 40, whole: false }, o), 'cancel');
});

test('splitActed: a cancel email already acted on is set aside, the rest is applied', () => {
  const a = { id: 'm:1' }, b = { id: 'm:2' };
  assert.deepEqual(splitActed([a, b], new Set(['m:1'])), { fresh: [b], repeats: [a] });
  assert.deepEqual(splitActed([a, b], new Set()), { fresh: [a, b], repeats: [] });
  assert.ok(ACTED_HOLD_REASONS.has('partial-cancel-already') && ACTED_HOLD_REASONS.has('partial-cancel-applied'));
  assert.ok(!ACTED_HOLD_REASONS.has('partial-cancel'), 'a partial cancel that applied nothing is read again');
  assert.ok(!ACTED_HOLD_REASONS.has('locked-order'), 'a locked order may be unlocked: its email is read again');
});

test('a BuyingGroup upload-deadline notice is held once as an alert and writes nothing', () => {
  const bg = { platform: 'BuyingGroup' as const, kind: 'other' as const, orderNumber: '', from: 'support@buyinggroup.example.test', senders: ['support@buyinggroup.example.test'] };
  const plan = planAutoImport([
    email({ uid: 'm:u', ...bg, recipients: ['kim@orders.example.test'], bgUploadDeadline: { commitmentId: null } }),
    email({ uid: 'm:v', ...bg, recipients: ['me@personal.example.test'], bgUploadDeadline: { commitmentId: 'CM-1000000001' } }),
  ], ctx({ commitmentOwners: id => (id === 'CM-1000000001' ? [1] : []) }));
  assert.deepEqual(plan.held.map(h => [h.id, h.userId, h.reason]), [['m:u', 2, 'needs-review'], ['m:v', 1, 'needs-review']]);
  assert.ok(plan.held.every(h => needsAttention(h.reason)));
  assert.equal(plan.users.size, 0);
  assert.equal(plan.priceChanges.length + plan.expiries.length + plan.receipts.length, 0);
});

test('addressUpdateBuyer: a new ship-to moves the order to the group whose address it is', () => {
  const rules = [{ pattern: '1 Depot Way, Springfield, IL 62701', buyerId: 2 }, { pattern: '9 Dock Rd, Shelbyville, IL 62565', buyerId: 1 }];
  assert.equal(addressUpdateBuyer({ buyerId: 1 }, 'Sam - Springfield, IL', rules), 2);
  // no rule for the new address: the buyer stays
  assert.equal(addressUpdateBuyer({ buyerId: 1 }, 'Sam - Ogdenville, IL', rules), 1);
  assert.equal(addressUpdateBuyer({ buyerId: null }, 'Sam - Shelbyville, IL', rules), 1);
});
