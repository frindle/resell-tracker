/**
 * Geometry for the budget charts.
 *
 *   node --experimental-strip-types --test components/chartMath.test.ts
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extent, moneyAxis, niceScale, placeLabels, pos } from './chartMath.ts';

test('extent: all null and empty give [0, 0]', () => {
  assert.deepEqual(extent([null, null], true), [0, 0]);
  assert.deepEqual(extent([], false), [0, 0]);
});

test('extent: one point, with and without zero', () => {
  assert.deepEqual(extent([500, null], false), [500, 500]);
  assert.deepEqual(extent([500], true), [0, 500]);
});

test('extent: all negative reaches up to zero when asked', () => {
  assert.deepEqual(extent([-300, -100], true), [-300, 0]);
  assert.deepEqual(extent([-300, -100], false), [-300, -100]);
});

test('niceScale: all zero still gets a real axis', () => {
  assert.deepEqual(niceScale(0, 0), { ticks: [0, 50, 100], lo: 0, hi: 100 });
});

test('niceScale: clean ticks', () => {
  assert.deepEqual(niceScale(0, 1000), { ticks: [0, 500, 1000], lo: 0, hi: 1000 });
  assert.deepEqual(niceScale(0, 80).ticks, [0, 20, 40, 60, 80]);
});

test('niceScale: all negative and mixed signs keep zero as a tick', () => {
  assert.deepEqual(niceScale(-300, 0).ticks, [-300, -200, -100, 0]);
  const m = niceScale(-120, 940);
  assert.deepEqual(m.ticks, [-500, 0, 500, 1000]);
  assert.ok(m.lo <= -120 && m.hi >= 940);
});

test('niceScale: one point (flat, nonzero)', () => {
  const s = niceScale(500, 500);
  assert.ok(s.lo <= 500 && s.hi > 500 && s.ticks.length >= 2);
});

test('pos: percent along the scale, flat scale is 0', () => {
  assert.equal(pos(50, 0, 100), 50);
  assert.equal(pos(-100, -200, 0), 50);
  assert.equal(pos(7, 7, 7), 0);
});

test('moneyAxis: whole dollars with k and M', () => {
  assert.deepEqual([80000, 200000, 150000, 2000000, -150000, 0, -20].map(moneyAxis), ['$800', '$2k', '$1.5k', '$20k', '-$1.5k', '$0', '$0']);
});

test('placeLabels: keeps first and last, drops crowded ones, stays inside the box', () => {
  const items = [0, 25, 50, 75, 100].map(at => ({ at, w: 40 }));
  assert.deepEqual(placeLabels(items, 400).map(l => l.i), [0, 1, 2, 3, 4]);
  assert.deepEqual(placeLabels(items, 120).map(l => l.i), [0, 4]);
  assert.deepEqual(placeLabels(items, 400).map(l => l.left), [0, 80, 180, 280, 360]);
  assert.deepEqual(placeLabels(items, 0), []);
});
