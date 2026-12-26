import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelEffect, dayName, limitWait, storePause, walmartUsed, type PastCancel, type PastOrder } from './limits.ts';

const NOW = new Date('2026-12-09T18:00:00Z'); // a Wednesday, 10 AM in Los Angeles
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const widget = { titles: ['Acme Kettle 1.7L Electric Gooseneck'], asins: ['B0ACMEKET1'] };
const order = (o: Partial<PastOrder>): PastOrder => ({ platform: 'Amazon', titles: ['Acme Kettle 1.7L Electric Gooseneck'], asins: [], at: ago(48), exact: true, egiftAt: null, ...o });
const cancel = (o: Partial<PastCancel>): PastCancel => ({ orderId: 1, platform: 'Walmart', item: 'Acme Kettle 1.7L Electric Gooseneck', units: 4, by: 'store', at: ago(24), exact: true, mine: true, ...o });

test('days are named the way a person says them, in Los Angeles time', () => {
  assert.deepEqual([0, 24, -24, 72, -48, 24 * 20].map(h => dayName(new Date(NOW.getTime() + h * 3_600_000), NOW)), ['today', 'tomorrow', 'yesterday', 'Saturday', 'Monday', 'Dec 29']);
});

test('Amazon: the same product within 7 days waits for the reset', () => {
  const w = limitWait('amazon', widget, [order({})], NOW)!;
  assert.equal(w.until.toISOString(), new Date(ago(48).getTime() + 7 * 86_400_000).toISOString());
  assert.match(w.text, /resets Monday at 10:00 AM/);
  assert.equal(limitWait('amazon', widget, [order({ at: ago(24 * 8) })], NOW), null);
  assert.equal(limitWait('amazon', widget, [order({ titles: ['Globex Toaster 4 Slice Steel'] })], NOW), null);
  assert.ok(limitWait('amazon', widget, [order({ titles: ['Small Kitchen Appliances (1 items)'], asins: ['B0ACMEKET1'] })], NOW));
});

test('an order with only a day counts from the end of it and shows no clock time', () => {
  const w = limitWait('amazon', widget, [order({ at: new Date('2026-12-07T00:00:00Z'), exact: false })], NOW)!;
  assert.equal(w.until.toISOString(), '2026-12-15T00:00:00.000Z');
  assert.doesNotMatch(w.text, /\d:\d\d/);
});

test('Walmart: two non-Apple orders in 24 hours fill the slots; Apple products have no rule', () => {
  const w = (h: number, title = 'Globex Toaster 4 Slice') => order({ platform: 'Walmart', titles: [title], at: ago(h) });
  assert.equal(limitWait('walmart', widget, [w(3), w(30)], NOW), null);
  assert.equal(limitWait('walmart', widget, [w(3), w(20)], NOW)!.until.getTime(), ago(20).getTime() + 86_400_000);
  // Three in the window: two must free up before there is room.
  assert.equal(limitWait('walmart', widget, [w(3), w(10), w(20)], NOW)!.until.getTime(), ago(10).getTime() + 86_400_000);
  assert.equal(limitWait('walmart', { titles: ['Apple AirPods 5'], asins: [] }, [w(3), w(20)], NOW), null);
  assert.equal(walmartUsed([w(3), w(4, 'Apple AirPods 5')], NOW).length, 1);
});

test('Costco: gift cards only, 14 days from the eGift email', () => {
  const card = { titles: ['Fake Mart $50 Gift Card'], asins: [] };
  const o = order({ platform: 'Costco', titles: ['Fake Mart $50 Gift Card'], at: ago(24 * 10), egiftAt: ago(24 * 9) });
  assert.equal(limitWait('costco', card, [o], NOW)!.until.getTime(), ago(24 * 9).getTime() + 14 * 86_400_000);
  assert.equal(limitWait('costco', widget, [o], NOW), null);
});

test('a store cancel pauses that item at that store, and says so in plain words', () => {
  const p = cancelEffect('walmart', 'Walmart', widget, [cancel({})], NOW).pause!;
  assert.equal(p.text, 'Walmart cancelled this yesterday, paused until Friday');
  assert.equal(p.orderId, 1);
  assert.equal(cancelEffect('amazon', 'Amazon', widget, [cancel({})], NOW).pause, null);
  assert.equal(cancelEffect('walmart', 'Walmart', { titles: ['Globex Toaster 4 Slice Steel'], asins: [] }, [cancel({})], NOW).pause, null);
});

test('a second cancel waits longer; after the wait fewer are suggested; later it is forgotten', () => {
  assert.match(cancelEffect('walmart', 'Walmart', widget, [cancel({}), cancel({ orderId: 2, at: ago(100) })], NOW).pause!.text, /paused until Tuesday/);
  assert.deepEqual(cancelEffect('walmart', 'Walmart', widget, [cancel({ at: ago(24 * 4) })], NOW).lower?.units, 2);
  assert.deepEqual(cancelEffect('walmart', 'Walmart', widget, [cancel({ at: ago(24 * 15) })], NOW), { pause: null, lower: null });
});

test("the person's own cancel and a package the carrier returned mean nothing", () => {
  for (const by of ['self', 'carrier'] as const) assert.deepEqual(cancelEffect('walmart', 'Walmart', widget, [cancel({ by })], NOW), { pause: null, lower: null });
  assert.equal(storePause('walmart', 'Walmart', [1, 2, 3].map(i => cancel({ orderId: i, by: 'self' })), NOW), null);
});

test('when the record does not say who cancelled, the text says that', () => {
  assert.match(cancelEffect('walmart', 'Walmart', widget, [cancel({ by: 'unknown' })], NOW).pause!.text, /who cancelled is not recorded, paused until/);
  assert.match(cancelEffect('walmart', 'Walmart', widget, [cancel({ mine: false })], NOW).pause!.text, /household order/);
  assert.equal(cancelEffect('walmart', 'Walmart', widget, [cancel({ mine: false })], NOW).pause!.orderId, null);
});

test('three cancels in a week pause the whole store; two do not', () => {
  const c = [cancel({ orderId: 1, at: ago(20), item: 'A' }), cancel({ orderId: 2, at: ago(50), item: 'B' }), cancel({ orderId: 3, at: ago(90), item: 'C' })];
  assert.match(storePause('walmart', 'Walmart', c, NOW)!.text, /3 Walmart orders were cancelled within 7 days, so all of Walmart is paused until Sunday/);
  assert.equal(storePause('walmart', 'Walmart', c.slice(0, 2), NOW), null);
  assert.equal(storePause('amazon', 'Amazon', c, NOW), null);
  assert.equal(storePause('walmart', 'Walmart', c.map(x => ({ ...x, at: new Date(x.at.getTime() - 6 * 86_400_000) })), NOW), null);
});
