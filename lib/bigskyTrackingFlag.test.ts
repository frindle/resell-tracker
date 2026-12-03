import test from 'node:test';
import assert from 'node:assert/strict';
import { trackingFlagChange, bigSkyKnows, orderTrackings, allTrackingsKnown } from './bigskyTrackingFlag.ts';

// Two UPS packages on one order; BigSky was sent only the first.
const FIRST = '1ZX000000000000011';
const SECOND = '1ZX000000000000022';
const known = new Set(orderTrackings(FIRST));
const order = (over: Partial<Parameters<typeof trackingFlagChange>[0]> = {}) => ({
  trackingNumbers: `${FIRST},${SECOND}`, trackingSubmittedToBg: false, salePriceSynced: false, bigSky: true, ...over,
});

test('one package BigSky has does not mark the whole order sent', () => {
  assert.equal(trackingFlagChange(order(), known, true), null);
});

test('an order marked sent goes back to the sweep when BigSky lacks one of its packages', () => {
  assert.equal(trackingFlagChange(order({ trackingSubmittedToBg: true }), known, true), 'clear');
});

test('every package listed: confirmed when unmarked, left alone when marked', () => {
  const all = new Set(orderTrackings(`${FIRST},${SECOND}`));
  assert.equal(trackingFlagChange(order(), all, true), 'confirm');
  assert.equal(trackingFlagChange(order({ trackingSubmittedToBg: true }), all, true), null);
});

test('never cleared without a usable BigSky list, on a paid order or on another group\'s order', () => {
  assert.equal(trackingFlagChange(order({ trackingSubmittedToBg: true }), known, false), null);
  assert.equal(trackingFlagChange(order({ trackingSubmittedToBg: true, salePriceSynced: true }), known, true), null);
  assert.equal(trackingFlagChange(order({ trackingSubmittedToBg: true, bigSky: false }), known, true), null);
});

test('no tracking: nothing to do', () => {
  assert.equal(trackingFlagChange(order({ trackingNumbers: null }), known, true), null);
  assert.equal(trackingFlagChange(order({ trackingNumbers: ' , ' }), known, true), null);
});

test('a USPS 420+ZIP barcode counts as the same package', () => {
  const usps = '9400111899223197428490';
  assert.equal(bigSkyKnows(new Set(['42094110' + usps]), usps), true);
  assert.equal(trackingFlagChange(order({ trackingNumbers: usps }), new Set(['42094110' + usps]), true), 'confirm');
});
