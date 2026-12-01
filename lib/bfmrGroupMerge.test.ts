// Finding 36: a group merged into another by one tracking number must not
// swallow a third group that shares its other tracking number.
//
//   node --experimental-strip-types --test lib/bfmrGroupMerge.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeGroupsByTracking } from './bfmrGroupMerge.ts';

type Item = { id: string; t: string; payout: number };
const it = (id: string, t: string, payout = 10): Item => ({ id, t, payout });
const run = (grouped: Map<string, Item[]>, direct: string[] = []) => {
  const r = mergeGroupsByTracking(grouped, i => i.t, k => direct.includes(k));
  for (const k of r.mergedGroupKeys) grouped.delete(k);
  return r;
};
const total = (grouped: Map<string, Item[]>) =>
  [...grouped.values()].flat().reduce((s, i) => s + i.payout, 0);

test('chain B-A-C keeps C: A merges into B, then C joins the surviving group', () => {
  const grouped = new Map<string, Item[]>([
    ['B', [it('b1', 't1', 10)]],
    ['A', [it('a1', 't1', 20), it('a2', 't2', 30)]],
    ['C', [it('c1', 't2', 40)]],
  ]);
  const r = run(grouped);
  assert.deepEqual([...grouped.keys()], ['B']);
  assert.equal(total(grouped), 100, 'no item lost');
  assert.equal(new Set(grouped.get('B')!.map(i => i.id)).size, 4, 'each item once');
  assert.equal(r.trackingToGroupKey.get('t2'), 'B', 'later lookups point at the survivor');
  assert.deepEqual(r.trackingToGroupKeys.get('t2'), ['B']);
});

test('two groups sharing two trackings merge once, not twice', () => {
  const grouped = new Map<string, Item[]>([
    ['A', [it('a1', 't1'), it('a2', 't2')]],
    ['B', [it('b1', 't1'), it('b2', 't2')]],
  ]);
  run(grouped);
  assert.deepEqual([...grouped.keys()], ['A']);
  assert.equal(grouped.get('A')!.length, 4, 'B items copied once');
});

test('groups that already have a DB order stay separate', () => {
  const grouped = new Map<string, Item[]>([
    ['A', [it('a1', 't1')]],
    ['B', [it('b1', 't1')]],
  ]);
  const r = run(grouped, ['A']);
  assert.deepEqual([...grouped.keys()], ['A', 'B']);
  assert.equal(r.mergedGroupKeys.size, 0);
});
