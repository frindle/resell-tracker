// Unit tests for the BG payment -> receipts ledger. Made-up ids and amounts only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bonusRowsApart, ledgerFromFeed, buildPaymentLedger, heldReceiptKeys, notVoided, openPaymentIds, uniqueSubset, receiptCreditsOf, orderCentsOfReceipts, paymentBonusCents, requestedByOrder, withLedgerPaid, withRequested, bgTime, type ReceiptCredit } from './bgPaymentLedger.ts';
import type { MoneyItem } from './moneyMissing.ts';

const t = (s: string) => bgTime(s)!;
const cr = (receiptId: string, cents: number, at: string): ReceiptCredit => ({ receiptId, cents, at: t(at) });
const pay = (id: string, cents: number, at: string) => ({ id, cents, at: t(at) });

test('bgTime reads BG and ISO stamps consistently', () => {
  assert.equal(bgTime('03-02-2027 10:00:00'), bgTime('2027-03-02T10:00:00'));
  assert.equal(bgTime('2027-03-02 10:00:00'), bgTime('2027-03-02T10:00:00Z'));
  assert.equal(bgTime('nope'), null);
});

test('a credit left over after a PAID payment matched by subset is held, not read as paid', () => {
  const credits = [cr('A', 10005, '2027-03-01T08:00:00'), cr('B', 5005, '2027-03-01T09:00:00'), cr('X', 905, '2027-03-01T10:00:00')];
  const l = buildPaymentLedger(credits, [pay('P1', 15010, '2027-03-01T12:00:00')]);
  assert.deepEqual([...(l.byPayment.get('P1') ?? [])].sort(), ['A', 'B']);
  assert.deepEqual(l.unassignedReceipts, ['X']);
  assert.deepEqual([...heldReceiptKeys(l, new Set())], ['X']);
});

test('heldReceiptKeys: open payments hold their receipts; an unassigned PAID payment\'s window is paid; the unrequested balance is held', () => {
  const credits = [
    cr('1', 1005, '2027-03-01T08:00:00'), cr('2', 2005, '2027-03-02T08:00:00'), // swept by PAID P1 (does not add up, no unique subset)
    cr('3', 3005, '2027-03-03T08:00:00'), // covered by REQUESTED P2
    cr('4', 4005, '2027-03-04T08:00:00'), // after the last payment
  ];
  const l = buildPaymentLedger(credits, [pay('P1', 9999, '2027-03-02T12:00:00'), pay('P2', 3005, '2027-03-03T12:00:00')]);
  assert.deepEqual(l.unassignedPayments.map(u => u.id), ['P1']);
  assert.deepEqual([...heldReceiptKeys(l, new Set(['P2']))].sort(), ['3', '4']);
});

test('uniqueSubset gives up (null) past the memo cap, and still finds the subset under the default cap', () => {
  assert.deepEqual(uniqueSubset([1, 2, 4, 8, 16], 31), [0, 1, 2, 3, 4]);
  assert.equal(uniqueSubset([1, 2, 4, 8, 16], 31, 2), null);
});

test('receiptCreditsOf keeps Receipt rows only and reads amounts', () => {
  const rows = receiptCreditsOf([
    { type: 'Receipt', reference_id: 'R-101', amount: '858.05', created_dt: '2027-03-01T09:00:00' },
    { type: 'Payment', reference_id: 'P-9', amount: '-858.05', created_dt: '2027-03-01T10:00:00' },
    { type: 'Receipt', reference_id: 'R-102', amount: 0.05, created_dt: '2027-03-01T09:30:00' },
    { type: 'Receipt', reference_id: 'R-103', amount: 'x', created_dt: '2027-03-01T09:30:00' },
  ]);
  assert.deepEqual(rows.map(r => [r.receiptId, r.cents]), [['101', 85805], ['102', 5]]);
});

test('sweep: each payment covers the credits since the previous request, a $0.05-only receipt included', () => {
  const credits = [
    cr('1', 85805, '2027-03-01T08:00:00'), cr('2', 35205, '2027-03-01T09:00:00'),
    cr('3', 5, '2027-03-05T08:00:00'), cr('4', 5405, '2027-03-05T09:00:00'), cr('5', 60005, '2027-03-06T09:00:00'),
  ];
  const l = buildPaymentLedger(credits, [pay('PA', 121010, '2027-03-01T12:00:00'), pay('PB', 65415, '2027-03-06T12:00:00')]);
  assert.deepEqual(l.byPayment.get('PA'), ['1', '2']);
  assert.deepEqual(l.byPayment.get('PB'), ['3', '4', '5']);
  assert.deepEqual([l.unassignedPayments, l.unassignedReceipts, l.afterLastPayment], [[], [], []]);
});

test('credits after the last payment are the unrequested balance; a REQUESTED payment is in byPayment', () => {
  const credits = [cr('1', 10005, '2027-03-01T08:00:00'), cr('2', 20005, '2027-03-02T08:00:00')];
  const l = buildPaymentLedger(credits, [pay('PA', 10005, '2027-03-01T12:00:00')]);
  assert.deepEqual(l.byPayment.get('PA'), ['1']);
  assert.deepEqual(l.afterLastPayment, ['2']);
  assert.deepEqual(l.unassignedReceipts, ['2']);
});

test('exact-subset fallback: window does not add up, but one subset of earlier credits does', () => {
  // credit 1 was swept into nothing we know; the window (2) plus the older credit 1 is the payment
  const credits = [cr('1', 30005, '2027-03-01T08:00:00'), cr('2', 70005, '2027-03-03T08:00:00'), cr('3', 9905, '2027-03-02T08:00:00')];
  const l = buildPaymentLedger(credits, [pay('PA', 100010, '2027-03-03T12:00:00')]);
  assert.deepEqual([...(l.byPayment.get('PA') ?? [])].sort(), ['1', '2']);
  assert.deepEqual(l.unassignedReceipts, ['3']);
});

test('ambiguous or impossible: left unassigned and reported, never guessed', () => {
  const ambiguous = [cr('1', 10005, '2027-03-01T08:00:00'), cr('2', 10005, '2027-03-01T09:00:00'), cr('3', 5, '2027-03-02T08:00:00'), cr('4', 7, '2027-03-02T09:00:00')];
  // 100.10 = 1+2? no: window (all four) sums 200.22; subsets reaching 100.05 are {1} or {2}
  const a = buildPaymentLedger(ambiguous, [pay('PA', 10005, '2027-03-02T12:00:00')]);
  assert.equal(a.byPayment.size, 0);
  assert.equal(a.unassignedPayments[0].id, 'PA');
  assert.deepEqual(a.unassignedPayments[0].windowReceipts.sort(), ['1', '2', '3', '4']);
  const none = buildPaymentLedger([cr('1', 10005, '2027-03-01T08:00:00')], [pay('PA', 12345, '2027-03-02T12:00:00')]);
  assert.deepEqual([none.byPayment.size, none.unassignedPayments.length, none.unassignedReceipts], [0, 1, ['1']]);
});

test('an unassigned payment does not stop later payments from using their own window', () => {
  const credits = [cr('1', 11111, '2027-03-01T08:00:00'), cr('2', 20005, '2027-03-05T08:00:00')];
  const l = buildPaymentLedger(credits, [pay('PA', 99999, '2027-03-02T12:00:00'), pay('PB', 20005, '2027-03-06T12:00:00')]);
  assert.deepEqual(l.byPayment.get('PB'), ['2']);
  assert.deepEqual(l.unassignedPayments.map(u => u.id), ['PA']);
});

test('orderCentsOfReceipts: per-order cents carry the 5 cent reward and add up to the payment; unknown receipts give null', () => {
  const orders = [
    { id: 1, orderNumber: '111-0000001', salePrice: 100, bgExpectedPayout: 100, trackingNumbers: null, buyer: null },
    { id: 2, orderNumber: '111-0000002', salePrice: 50, bgExpectedPayout: 50, trackingNumbers: null, buyer: null },
  ];
  const rcpt = (id: string, order: string, total: number) => [id, { receipt_id: id, order_number: order, total, paid: true, status: 'paid' }] as const;
  const byKey = new Map<string, unknown>([rcpt('1', '1110000001', 100), rcpt('2', '1110000002', 50), rcpt('3', '1110000002', 0)]);
  const cents = new Map([['1', 10005], ['2', 5005], ['3', 5]]);
  const m = orderCentsOfReceipts(['1', '2', '3'], byKey, cents, orders)!;
  assert.deepEqual([...m].sort(), [[1, 10005], [2, 5010]]);
  assert.equal(orderCentsOfReceipts(['1', '9'], byKey, cents, orders), null);
  assert.equal(orderCentsOfReceipts(['1'], byKey, new Map([['1', 19999]]), orders), null); // not a few cents over its total
});

test('a receipt credited in two payments (its total, then a late 5 cent bonus): each payment keeps its own credit, and the bonus maps', () => {
  const l = buildPaymentLedger(
    [cr('7', 6007, '2027-03-01T08:00:00'), cr('1', 60005, '2027-03-05T08:00:00'), cr('2', 5405, '2027-03-05T09:00:00'), cr('7', 5, '2027-03-05T10:00:00')],
    [pay('PA', 6007, '2027-03-01T12:00:00'), pay('PB', 65415, '2027-03-06T12:00:00')],
  );
  assert.deepEqual([...l.creditsByPayment.get('PA')!], [['7', 6007]]);
  const own = l.creditsByPayment.get('PB')!;
  assert.deepEqual([...own].sort(), [['1', 60005], ['2', 5405], ['7', 5]]);
  const orders = [
    { id: 1, orderNumber: '111-0000001', salePrice: 600, bgExpectedPayout: 600, trackingNumbers: null, buyer: null },
    { id: 2, orderNumber: '111-0000002', salePrice: 54, bgExpectedPayout: 54, trackingNumbers: null, buyer: null },
    { id: 7, orderNumber: '111-0000007', salePrice: 60.02, bgExpectedPayout: 60.02, trackingNumbers: null, buyer: null },
  ];
  const rcpt = (id: string, order: string, total: number) => [id, { receipt_id: id, order_number: order, total, paid: true, status: 'paid' }] as const;
  const byKey = new Map<string, unknown>([rcpt('1', '1110000001', 600), rcpt('2', '1110000002', 54), rcpt('7', '1110000007', 60.02)]);
  const rids = l.byPayment.get('PB')!;
  assert.equal(paymentBonusCents(rids, byKey, own), 15);
  assert.deepEqual([...orderCentsOfReceipts(rids, byKey, own, orders)!].sort(), [[1, 60010], [2, 5405]]); // adds up to 65415
  assert.deepEqual([...orderCentsOfReceipts(l.byPayment.get('PA')!, byKey, l.creditsByPayment.get('PA')!, orders)!], [[7, 6007]]);
});

test('a receipt paid in parts: each payment ties to the order at its own credit, and the paid amount is what the payments add up to', () => {
  const orders = [{ id: 1, orderNumber: '111-0000001', salePrice: 100, bgExpectedPayout: 100, trackingNumbers: null, buyer: null }];
  const rcpt = (totalPaid: number) => ({ receipt_id: 'R-1', order_number: '1110000001', total: 100, total_paid: totalPaid, paid: true, status: 'Verified' });
  const l = buildPaymentLedger(
    [cr('1', 205, '2027-03-01T08:00:00'), cr('1', 9800, '2027-03-05T08:00:00')],
    [pay('PA', 205, '2027-03-01T12:00:00'), pay('PB', 9800, '2027-03-06T12:00:00')],
  );
  const cents = (pid: string, r: unknown) => orderCentsOfReceipts(l.byPayment.get(pid)!, new Map([['1', r]]), l.creditsByPayment.get(pid)!, orders);
  for (const listed of [2, 100]) { // BG's total_paid holding one part only, or the whole
    assert.deepEqual([...cents('PA', rcpt(listed))!], [[1, 205]]);
    assert.deepEqual([...cents('PB', rcpt(listed))!], [[1, 9800]]);
  }
  // paid in full in one payment although total_paid is a few dollars low
  assert.deepEqual([...orderCentsOfReceipts(['1'], new Map([['1', rcpt(94)]]), new Map([['1', 10005]]), orders)!], [[1, 10005]]);

  const paid = (listed: number, open: string[] = []) => (withLedgerPaid([rcpt(listed)], l, new Set(open))[0] as { total_paid: number }).total_paid;
  assert.equal(paid(2), 100);        // both parts, never over the total
  assert.equal(paid(2, ['PB']), 2);  // the second part is requested, not sent: only a cent-size bonus above the listed part
  assert.equal(paid(100, ['PB']), 100); // never lowered
});

test('a voided payment before its PAID re-request: the PAID one takes the receipts and nothing is held; SENT is not open', () => {
  const credits = [cr('A', 1000, '2027-01-01T10:00:00'), cr('B', 500, '2027-01-01T10:10:00')];
  const pays = [
    { payment_id: 'V', status: 'VOIDED', ...pay('V', 1500, '2027-01-01T11:00:00') },
    { payment_id: 'P', status: 'PAID', ...pay('P', 1500, '2027-01-01T11:45:00') },
    { payment_id: 'S', status: 'SENT', ...pay('S', 700, '2027-01-02T11:00:00') },
  ];
  const live = notVoided(pays);
  assert.deepEqual(live.map(p => p.id), ['P', 'S']);
  const l = buildPaymentLedger(credits, live);
  assert.deepEqual(l.byPayment.get('P'), ['A', 'B']);
  assert.deepEqual([...heldReceiptKeys(l, openPaymentIds(pays))], []);
  assert.deepEqual([...openPaymentIds([{ payment_id: 'R', status: 'REQUESTED' }])], ['R']);
});

test('paymentBonusCents: credit above the receipt total (1-10 cents), a bonus-only credit counts whole, anything else adds 0', () => {
  const rec = new Map<string, unknown>([['1', { total: '600.00' }], ['2', { total: '54.00' }], ['4', { total: '10.00' }]]);
  const credit = new Map([['1', 60005], ['2', 5405], ['3', 5], ['4', 1100]]);
  assert.equal(paymentBonusCents(['1', '2', '3'], rec, credit), 15);
  assert.equal(paymentBonusCents(['4', '9'], rec, credit), 0);
});

test('orderCentsOfReceipts: shared boxes are split over all the payment receipts at once (waterfall), not one receipt at a time', () => {
  const o = (id: number, orderNumber: string | null, trackingNumbers: string | null) => ({ id, orderNumber, salePrice: 100, bgExpectedPayout: 100, trackingNumbers, buyer: null });
  const orders = [o(1, null, '1111'), o(2, null, '1111,2222'), o(3, '111-0000003', '2222')];
  const r = (id: string, total: number, extra: Record<string, unknown>) => [id, { receipt_id: id, total, paid: true, status: 'paid', ...extra }] as const;
  const byKey = new Map<string, unknown>([
    r('1', 100, { tracking: { tracking_id: '1111' } }), r('2', 100, { tracking: { tracking_id: '2222' } }), r('3', 40, { order_number: '1110000003' }),
  ]);
  const cents = new Map([['1', 10005], ['2', 10005], ['3', 4005]]);
  const m = orderCentsOfReceipts(['1', '2', '3'], byKey, cents, orders)!;
  // Order 3 has 40 in its own box, so 60 is outstanding: the second shared box gives it 60 and order 2 the remaining 40 (one at a time it was 100 / 0).
  assert.deepEqual([...m].sort(), [[1, 10005], [2, 4000], [3, 10010]]);
});

test('orderCentsOfReceipts: a receipt with several credit rows in one payment counts once, not once per row', () => {
  const l = buildPaymentLedger([cr('5', 5002, '2027-03-01T08:00:00'), cr('5', 5003, '2027-03-01T08:00:01')], [pay('PA', 10005, '2027-03-02T12:00:00')]);
  const rids = l.byPayment.get('PA')!;
  assert.deepEqual(rids, ['5']);
  const orders = [{ id: 1, orderNumber: '111-0000001', salePrice: 100, bgExpectedPayout: 100, trackingNumbers: null, buyer: null }];
  const byKey = new Map<string, unknown>([['5', { receipt_id: '5', order_number: '1110000001', total: 100, paid: true, status: 'paid' }]]);
  assert.deepEqual([...orderCentsOfReceipts(rids, byKey, l.creditsByPayment.get('PA')!, orders)!], [[1, 10005]]);
  assert.deepEqual([...orderCentsOfReceipts(['5', '5'], byKey, l.creditsByPayment.get('PA')!, orders)!], [[1, 10005]]); // a repeated id too
});

test('orderCentsOfReceipts: orders sharing one box add up to the payment exactly (no 1 cent drift from rounding each alone)', () => {
  const o = (id: number) => ({ id, orderNumber: null, salePrice: 33.335, bgExpectedPayout: 33.335, trackingNumbers: '1111', buyer: null });
  const byKey = new Map<string, unknown>([['1', { receipt_id: '1', total: 100, paid: true, status: 'paid', tracking: { tracking_id: '1111' } }]]);
  const m = orderCentsOfReceipts(['1'], byKey, new Map([['1', 10005]]), [o(1), o(2), o(3)]);
  assert.equal(m == null ? 10005 : [...m.values()].reduce((a, b) => a + b, 0), 10005);
});

// Feed rows and payments for ledgerFromFeed, made-up ids.
const row = (id: string, amount: string, at: string) => ({ type: 'Receipt', reference_id: `R-${id}`, amount, created_dt: at });
const bgPay = (id: string, amount: string, status: string, at: string) => ({ payment_id: id, amount, status, created_dt: at });
const heldOf = (feed: ReturnType<typeof ledgerFromFeed>, payments: { status: string; payment_id: string }[]) =>
  [...heldReceiptKeys(feed.ledger!, openPaymentIds(payments))].sort();

test('ledgerFromFeed: a receipt paid out by a sent payment is not held', () => {
  const pays = [bgPay('P1', '10.05', 'SENT', '2027-03-01 12:00:00')];
  const feed = ledgerFromFeed([row('1', '10.05', '2027-03-01 08:00:00')], pays);
  assert.deepEqual(heldOf(feed, pays), []);
});

test('ledgerFromFeed: a receipt covered by a requested payment is held', () => {
  const pays = [bgPay('P1', '10.05', 'REQUESTED', '2027-03-01 12:00:00')];
  const feed = ledgerFromFeed([row('1', '10.05', '2027-03-01 08:00:00')], pays);
  assert.deepEqual(heldOf(feed, pays), ['1']);
});

test('ledgerFromFeed: a receipt with no credit is not held', () => {
  const pays = [bgPay('P1', '10.05', 'REQUESTED', '2027-03-01 12:00:00')];
  const feed = ledgerFromFeed([row('1', '10.05', '2027-03-01 08:00:00')], pays);
  assert.equal(heldOf(feed, pays).includes('2'), false);
});

test('ledgerFromFeed: an unusable feed gives a null ledger', () => {
  assert.equal(ledgerFromFeed([], [bgPay('P1', '1.00', 'SENT', '2027-03-01 12:00:00')]).ledger, null); // no credits
  assert.equal(ledgerFromFeed([row('1', '1.00', '2027-03-01 08:00:00')], [bgPay('P1', 'x', 'SENT', 'nope')]).ledger, null); // unreadable payment
});

test('bonusRowsApart: a late bonus does not hold its paid-out receipt, requested or not', () => {
  const sent = bgPay('P1', '60.07', 'SENT', '2027-03-01 12:00:00');
  const requested = bgPay('P2', '10.10', 'REQUESTED', '2027-03-03 12:00:00');
  const rows = [row('7', '60.07', '2027-03-01 08:00:00'), row('7', '0.05', '2027-03-02 08:00:00'), row('8', '10.05', '2027-03-02 09:00:00')];
  for (const pays of [[sent, requested], [sent]]) {
    assert.deepEqual(heldOf(ledgerFromFeed(rows, pays), pays), ['7', '8']); // what the sync sees, unchanged
    assert.deepEqual(heldOf(ledgerFromFeed(bonusRowsApart(rows), pays), pays), ['7-bonus', '8']);
  }
});

test('bonusRowsApart: 10 cents is a bonus, 11 is not; a row with no reference stays without one', () => {
  const at = '2027-03-01 08:00:00';
  const rows = [row('1', '0.10', at), row('2', '0.11', at), { type: 'Receipt', amount: '0.05', created_dt: at }];
  assert.deepEqual(bonusRowsApart(rows).map(r => r.reference_id), ['R-1-bonus', 'R-2', undefined]);
});

test('the renamed amount field: the rest of a disputed receipt ties to its own requested payment and order', () => {
  const now = (type: string, balance_delta: string | null, at: string) => ({ type, reference_id: 'R-1', balance_delta, bg_points_delta: null, created_dt: at });
  const rows = [
    now('RECEIPT', '80.00', '2027-03-01 08:00:00'),
    now('RECEIPT', '15.50', '2027-03-03 08:00:00'), // the dispute was accepted: BG raised the receipt to 95.50
  ];
  const noMoney = [now('RECEIPT', '0.00', '2027-03-03 08:30:00'), now('BG_POINTS', '7.00', '2027-03-03 08:40:00'), now('PAYMENT', '-80.00', '2027-03-01 12:00:00')];
  assert.deepEqual(receiptCreditsOf(noMoney), []);
  const pays = [bgPay('P1', '80.00', 'PAID', '2027-03-01 12:00:00'), bgPay('P2', '15.50', 'REQUESTED', '2027-03-03 12:00:00')];
  const ledger = ledgerFromFeed([...rows, ...noMoney], pays).ledger!;
  assert.deepEqual([...ledger.byPayment], [['P1', ['1']], ['P2', ['1']]]);
  const orders = [{ id: 1, orderNumber: '111-0000001', salePrice: 95.5, bgExpectedPayout: 95.5, trackingNumbers: null, buyer: null }];
  const receipt = { receipt_id: 'R-1', order_number: '1110000001', total: 95.5, total_paid: 80, paid: true, status: 'Verified' };
  assert.deepEqual([...orderCentsOfReceipts(['1'], new Map([['1', receipt]]), ledger.creditsByPayment.get('P2')!, orders)!], [[1, 1550]]);
  assert.deepEqual(bonusRowsApart([now('RECEIPT', '0.05', '2027-03-02 08:00:00'), rows[1]]).map(r => r.reference_id), ['R-1-bonus', 'R-1']);
});

test('requested payments show on the order they are for, until they are sent', () => {
  const rows = [row('1', '80.00', '2027-03-01 08:00:00'), row('1', '15.50', '2027-03-03 08:00:00'), row('2', '5.00', '2027-03-05 08:00:00')];
  const pays = (status: string) => [
    bgPay('P1', '80.00', 'PAID', '2027-03-01 12:00:00'), bgPay('P2', '15.50', status, '2027-03-03 12:00:00'), bgPay('P3', '5.00', status, '2027-03-05 12:00:00'),
  ];
  const orders = [{ id: 1, orderNumber: '111-0000001', salePrice: 100.5, bgExpectedPayout: 100.5, trackingNumbers: null, buyer: null }];
  const receipt = (id: string, total: number) => ({ receipt_id: `R-${id}`, order_number: '1110000001', total, status: 'Verified' }); // no paid mark, as BG lists them now
  const byKey = new Map([['1', receipt('1', 95.5)], ['2', receipt('2', 5)]]);
  const of = (status: string) => requestedByOrder(pays(status), ledgerFromFeed(rows, pays(status)).ledger!, byKey, orders);
  assert.deepEqual(of('REQUESTED'), { 1: { cents: 2050, day: '2027-03-05' } });
  assert.deepEqual(of('PAID'), {});

  const item = (orderId: number, reason: MoneyItem['reason']) => ({ orderId, reason, detail: 'x' }) as MoneyItem;
  assert.deepEqual(withRequested([item(1, 'short_paid'), item(2, 'short_paid'), item(1, 'refund')], of('REQUESTED')).map(i => i.detail),
    ['x\nPayment requested 2027-03-05: $20.50, not sent yet.', 'x', 'x']);
});

test('a payment BG is still processing is not paid yet', () => {
  const ids = ['REQUESTED', 'PROCESSING', 'PROCESSED', 'PAID', 'SENT', 'VOIDED'].map(status => ({ payment_id: status, status }));
  assert.deepEqual([...openPaymentIds(ids)], ['REQUESTED', 'PROCESSING', 'PROCESSED']);
});

test('withLedgerPaid: with no paid mark from BG, a receipt is paid at what the sent payments credited', () => {
  const l = buildPaymentLedger(
    [cr('1', 8005, '2027-03-01T08:00:00'), cr('2', 10, '2027-03-01T09:00:00'), cr('3', 4000, '2027-03-05T08:00:00')],
    [pay('PA', 8015, '2027-03-01T12:00:00'), pay('PB', 4000, '2027-03-06T12:00:00')],
  );
  const listed = (id: string, more = {}) => ({ receipt_id: `R-${id}`, total: '80.00', status: 'Verified', ...more });
  const [one, bonusOnly, requested, saysNo] = withLedgerPaid([listed('1'), listed('2'), listed('3'), listed('1', { paid: false })], l, new Set(['PB']));
  assert.deepEqual(one, listed('1', { paid: true, total_paid: 80 })); // never over the total
  assert.deepEqual(bonusOnly, listed('2'));
  assert.deepEqual(requested, listed('3'));
  assert.deepEqual(saysNo, listed('1', { paid: false })); // BG's own word stands
  assert.deepEqual(withLedgerPaid([listed('3')], l, new Set())[0], listed('3', { paid: true, total_paid: 40 })); // sent: paid in part
});
