import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withCancelledTotal, parseCancelledTotal, stripCancelledTotal } from './orderNotes.ts';

test('parseCancelledTotal reads what withCancelledTotal wrote', () => {
  assert.equal(parseCancelledTotal(withCancelledTotal('first note', 123.45)), 123.45);
  assert.equal(parseCancelledTotal('a\nCancelled order total: $9.00\nb'), 9);
});

test('parseCancelledTotal is null without a stored total', () => {
  assert.equal(parseCancelledTotal(null), null);
  assert.equal(parseCancelledTotal('just a note'), null);
  assert.equal(parseCancelledTotal('Cancelled order total: n/a'), null);
});

test('stripCancelledTotal removes only that line', () => {
  assert.equal(stripCancelledTotal(withCancelledTotal('first note', 50)), 'first note');
  assert.equal(stripCancelledTotal('a\nCancelled order total: $9.00\nb'), 'a\nb');
  assert.equal(stripCancelledTotal(withCancelledTotal(null, 50)), null);
  assert.equal(stripCancelledTotal('keep'), 'keep');
});
