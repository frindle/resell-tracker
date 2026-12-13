import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonReturnEvent, planReturnEvent, returnEventKind, eventKey, applyReturnEvent, isUndeliverableReturnRow, type AmazonReturnEvent, type ExistingReturn, type EventDeps } from './amazonReturnEvent.ts';

const ORDER = '111-0000001-0000002';
const PREP = `https://www.amazon.com/spr/returns/prep?contractId=11111111-2222-4333-8444-555555555555&rmaId=QxTestAbcRRMA&orderId=${ORDER}`;
const at = (d: string) => new Date(`${d}T12:00:00Z`);

test('subjects: started, drop-off, refunded; a cancellation refund is not a return', () => {
  assert.equal(returnEventKind('Return request confirmed for Example Headset'), 'started');
  assert.equal(returnEventKind('Reminder: drop off your return by Mon, Feb 1'), 'dropoff');
  assert.equal(returnEventKind('Refund issued for your return of Example Headset'), 'refunded');
  assert.equal(returnEventKind('Your refund for Example Headset'), 'refunded');
  assert.equal(returnEventKind('Fwd: Return request confirmed for Example Headset'), 'started');
  assert.equal(returnEventKind('Your refund for the cancelled order'), null);
  assert.equal(returnEventKind('Your Amazon.com order has shipped'), null);
});

test('started email: order, RMA, quantity, expected refund', () => {
  const ev = parseAmazonReturnEvent({
    subject: 'Return request confirmed for Example Headset', messageId: '<m1@x.test>', receivedAt: at('2026-12-01'),
    body: `Your return request is confirmed. View (${PREP}) Order # ${ORDER} Quantity: 2 Refund subtotal $123.45`,
  });
  assert.deepEqual(ev, { kind: 'started', orderNumber: ORDER, rmaId: 'QxTestAbcRRMA', messageId: '<m1@x.test>', at: '2026-12-01T12:00:00.000Z', quantity: 2, itemName: 'Example Headset', refundAmount: 123.45 });
});

test('refund email: amount, no RMA; one that never mentions a return is not read', () => {
  const ev = parseAmazonReturnEvent({
    subject: 'Refund issued for your return of Example Headset', messageId: '<m2@x.test>', receivedAt: at('2026-12-05'),
    body: `We have issued your refund for the item you returned. Order # ${ORDER} Refund total: $20.58`,
  });
  assert.equal(ev?.kind, 'refunded');
  assert.equal(ev?.refundAmount, 20.58);
  assert.equal(ev?.rmaId, null);
  assert.equal(parseAmazonReturnEvent({ subject: 'Your refund for Example Headset', messageId: 'a', receivedAt: at('2026-12-05'), body: `Price adjustment. Order # ${ORDER} Refund total: $2.00` }), null);
});

test('refund email with a subtotal above the total: the total, tax included, is the refund', () => {
  const ev = parseAmazonReturnEvent({
    subject: 'Your refund for Example Headset', messageId: '<m3@x.test>', receivedAt: at('2026-12-10'),
    body: `Your return has been received. Order # ${ORDER} Refund subtotal $12.99 Tax refund $1.09 Refund total $14.08`,
  });
  assert.equal(ev?.refundAmount, 14.08);
});

test('an email without an order number is not an event', () => {
  assert.equal(parseAmazonReturnEvent({ subject: 'Return request confirmed for X', messageId: 'a', receivedAt: at('2026-12-05'), body: 'hello' }), null);
});

const ev = (o: Partial<AmazonReturnEvent> = {}): AmazonReturnEvent => ({
  kind: 'started', orderNumber: ORDER, rmaId: 'QxTestAbcRRMA', messageId: '<m1@x.test>', at: '2026-12-01T12:00:00.000Z', quantity: 1, itemName: 'Example Headset', refundAmount: 20.58, ...o,
});
const row = (o: Partial<ExistingReturn> = {}): ExistingReturn => ({ id: 1, status: 'requested', quantity: 1, refundAmount: null, externalKey: eventKey(ev()), notes: 'Expected refund $20.58', ...o });

test('started creates a requested return keyed by the RMA; again it changes nothing', () => {
  const p = planReturnEvent(ev(), []);
  assert.equal(p.do, 'create');
  if (p.do === 'create') { assert.equal(p.key, `amz:${ORDER}:QxTestAbcRRMA`); assert.equal(p.data.status, 'requested'); assert.equal(p.data.notes, 'Expected refund $20.58'); }
  assert.deepEqual(planReturnEvent(ev(), [row()]), { do: 'none' });
});

test('drop-off never creates and never moves a return backwards', () => {
  assert.deepEqual(planReturnEvent(ev({ kind: 'dropoff', refundAmount: null }), []), { do: 'none' });
  assert.deepEqual(planReturnEvent(ev({ kind: 'dropoff', refundAmount: null }), [row({ status: 'refunded' })]), { do: 'none' });
});

test('refund with no RMA lands on the open return, takes its amount, and a second pass is a no-op', () => {
  const r = ev({ kind: 'refunded', rmaId: null, messageId: '<m2@x.test>', at: '2026-12-05T12:00:00.000Z', refundAmount: 20.58 });
  const p = planReturnEvent(r, [row()]);
  assert.equal(p.do, 'update');
  if (p.do === 'update') { assert.equal(p.data.status, 'refunded'); assert.equal(p.data.refundAmount, 20.58); assert.ok(p.data.refundedAt); }
  assert.deepEqual(planReturnEvent(r, [row({ status: 'refunded', refundAmount: 20.58 })]), { do: 'none' });
});

test('refund email with no amount falls back to the expected refund from the started email', () => {
  const p = planReturnEvent(ev({ kind: 'refunded', rmaId: null, refundAmount: null }), [row()]);
  assert.equal(p.do === 'update' && p.data.refundAmount, 20.58);
});

test('refund with no return on the order creates a refunded one, once', () => {
  const r = ev({ kind: 'refunded', rmaId: null, messageId: '<m3@x.test>', refundAmount: 9.99 });
  const p = planReturnEvent(r, []);
  assert.equal(p.do, 'create');
  if (p.do === 'create') {
    assert.equal(p.data.status, 'refunded');
    assert.equal(p.data.refundAmount, 9.99);
    assert.deepEqual(planReturnEvent(r, [{ id: 4, status: 'refunded', quantity: 1, refundAmount: 9.99, externalKey: p.key, notes: null }]), { do: 'none' });
  }
});

test('a second return with a new RMA is its own row', () => {
  const p = planReturnEvent(ev({ rmaId: 'QxOtherRMA', messageId: '<m9@x.test>' }), [row({ status: 'refunded', refundAmount: 20.58 })]);
  assert.equal(p.do, 'create');
});

test('a rejected return is never moved', () => {
  assert.notEqual(planReturnEvent(ev({ kind: 'refunded', rmaId: null }), [row({ status: 'rejected' })]).do, 'update');
  assert.deepEqual(planReturnEvent(ev(), [row({ status: 'rejected' })]), { do: 'none' });
});

test('a cancelled return is not reopened by a re-read, but real progress still moves it', () => {
  assert.deepEqual(planReturnEvent(ev(), [row({ status: 'cancelled' })]), { do: 'none' });
  assert.deepEqual(planReturnEvent(ev({ kind: 'dropoff', refundAmount: null }), [row({ status: 'cancelled' })]), { do: 'none' });
  const p = planReturnEvent(ev({ kind: 'refunded', refundAmount: 20.58 }), [row({ status: 'cancelled' })]);
  assert.equal(p.do === 'update' && p.data.status, 'refunded');
});

// The same email twice through the database layer, with an in-memory store.
function memory() {
  const rows: (ExistingReturn & { orderId: number })[] = [];
  const calls = { changed: 0 };
  const deps: EventDeps = {
    orderIdsByNumber: async n => (n === ORDER ? [1133] : []),
    returnsOf: async id => rows.filter(r => r.orderId === id),
    create: async (orderId, key, _item, data) => { rows.push({ id: rows.length + 1, orderId, externalKey: key, status: String(data.status), quantity: Number(data.quantity), refundAmount: (data.refundAmount as number | null) ?? null, notes: (data.notes as string | null) ?? null }); },
    update: async (id, data) => { Object.assign(rows.find(r => r.id === id)!, data); },
    changed: async () => { calls.changed++; },
  };
  return { rows, calls, deps };
}

test('processing the same started and refund emails twice leaves one refunded return and runs the follow-up only on change', async () => {
  const m = memory();
  const refund = ev({ kind: 'refunded', rmaId: null, messageId: '<m2@x.test>', at: '2026-12-05T12:00:00.000Z' });
  assert.equal(await applyReturnEvent(ev(), m.deps), true);
  assert.equal(await applyReturnEvent(ev(), m.deps), false);
  assert.equal(await applyReturnEvent(refund, m.deps), true);
  assert.equal(await applyReturnEvent(refund, m.deps), false);
  assert.equal(m.rows.length, 1);
  assert.equal(m.rows[0].status, 'refunded');
  assert.equal(m.rows[0].refundAmount, 20.58);
  assert.equal(m.calls.changed, 2);
});

test('isUndeliverableReturnRow: only the row an undeliverable refund email made on its own', () => {
  const t0 = new Date('2026-12-01T12:00:00Z');
  const row = { source: 'amazon_email', status: 'refunded', externalKey: `amz:${ORDER}:m0123456789abcdef`, bfmrLinkId: null, commitmentLinkId: null, createdAt: t0, updatedAt: new Date(t0.getTime() + 500) };
  assert.equal(isUndeliverableReturnRow(row, ORDER), true);
  assert.equal(isUndeliverableReturnRow(row, ORDER.replaceAll('-', '')), true, 'digits-only order number');
  assert.equal(isUndeliverableReturnRow({ ...row, source: null }, ORDER), false);
  assert.equal(isUndeliverableReturnRow({ ...row, source: 'bg' }, ORDER), false);
  assert.equal(isUndeliverableReturnRow({ ...row, status: 'requested' }, ORDER), false);
  assert.equal(isUndeliverableReturnRow({ ...row, externalKey: `amz:${ORDER}:QxTestAbcRRMA` }, ORDER), false, 'has an RMA');
  assert.equal(isUndeliverableReturnRow({ ...row, externalKey: 'amz:111-0000009-0000009:m0123456789abcdef' }, ORDER), false, 'another order');
  assert.equal(isUndeliverableReturnRow({ ...row, externalKey: null }, ORDER), false);
  assert.equal(isUndeliverableReturnRow({ ...row, updatedAt: new Date(t0.getTime() + 5000) }, ORDER), false, 'edited');
  assert.equal(isUndeliverableReturnRow({ ...row, bfmrLinkId: 3 }, ORDER), false);
  assert.equal(isUndeliverableReturnRow({ ...row, commitmentLinkId: 4 }, ORDER), false);
});

test('an order number that matches two orders, or none, is left alone', async () => {
  const m = memory();
  assert.equal(await applyReturnEvent(ev({ orderNumber: '999-0000000-0000000' }), m.deps), false);
  assert.equal(m.rows.length, 0);
});
