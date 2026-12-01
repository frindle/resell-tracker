import test from 'node:test';
import assert from 'node:assert/strict';
import { trackingMatches, splitGroupValue, groupPaymentDate, normalizeTracking } from './bigskyGroupSplit.ts';

const USPS = '9400111899223197428490';

test('trackingMatches: exact, or a USPS 420+ZIP prefix; never a short fragment', () => {
  assert.equal(trackingMatches(USPS, USPS), true);
  assert.equal(trackingMatches('42094110' + USPS, USPS), true);
  assert.equal(trackingMatches(USPS, '42094110' + USPS), true);
  assert.equal(trackingMatches(USPS, '8490'), false);
  assert.equal(trackingMatches(USPS, '1'), false);
  assert.equal(trackingMatches('', USPS), false);
  assert.equal(trackingMatches(USPS, '9400111899223197428491'), false);
  assert.equal(normalizeTracking('1Z 999-AA1'), '19991');
});

const A = { id: 1, itemDescription: 'Apple AirPods Pro 2' };
const B = { id: 2, itemDescription: 'Sony WH-1000XM5' };

test('splitGroupValue: shares always sum to the group total', () => {
  const sum = (m: Map<number, number>) => [...m.values()].reduce((s, v) => s + v, 0);
  // Both scanned lines name order A: B gets no share, and is not handed the full total.
  const both = splitGroupValue(400, [{ itemName: 'AirPods Pro 2', lineTotal: 200 }, { itemName: 'Airpods pro 2', lineTotal: 200 }], [A, B]);
  assert.equal(both.get(1), 400);
  assert.equal(both.has(2), false);
  assert.equal(sum(both), 400);
  // One line each.
  const each = splitGroupValue(550, [{ itemName: 'AirPods Pro 2', lineTotal: 200 }, { itemName: 'Sony WH-1000XM5', lineTotal: 350 }], [A, B]);
  assert.deepEqual([each.get(1), each.get(2)], [200, 350]);
  // An unnamed line goes to the order that got nothing.
  const rest = splitGroupValue(550, [{ itemName: 'AirPods Pro 2', lineTotal: 200 }, { itemName: 'Headphones', lineTotal: 350 }], [A, B]);
  assert.deepEqual([rest.get(1), rest.get(2)], [200, 350]);
  // No item breakdown: even split.
  const even = splitGroupValue(300, undefined, [A, B]);
  assert.deepEqual([even.get(1), even.get(2)], [150, 150]);
  // A single order takes the whole group.
  assert.equal(splitGroupValue(300, [{ itemName: 'x', lineTotal: 300 }], [B]).get(2), 300);
});

test('groupPaymentDate: paid only when every line with value is paid', () => {
  assert.equal(groupPaymentDate([{ lineTotal: 200, paymentDate: '2026-11-20' }, { lineTotal: 300, paymentDate: null }]), null);
  assert.equal(groupPaymentDate([{ lineTotal: 200, paymentDate: '2026-11-20' }, { lineTotal: 300, paymentDate: '2026-11-22' }]), '2026-11-22');
  assert.equal(groupPaymentDate([{ lineTotal: 200, paymentDate: '2026-11-20' }, { lineTotal: 0, paymentDate: null }]), '2026-11-20');
  assert.equal(groupPaymentDate([{ lineTotal: 200, paymentDate: null }]), null);
});
