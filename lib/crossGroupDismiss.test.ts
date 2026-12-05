import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { annotateDismissed, isDismissed, pairKey, parseDismissals, withDismissal, withoutDismissal } from './crossGroupDismiss.ts';
import type { CrossGroupFlag } from './crossGroup.ts';

const flag = (diff: number): CrossGroupFlag => ({ group: 'bg', id: 'k1', title: 't', payout: 100 + diff, diff, href: '/x', matchedBy: 'upc' });

test('pair key names both deals', () => {
  assert.equal(pairKey('bfmr', 's1', { group: 'bg', id: 'k1' }), 'bfmr:s1>bg:k1');
});

test('dismissed stays hidden while the gap does not grow past the threshold', () => {
  const d = { 'bfmr:s1>bg:k1': 10 };
  assert.equal(isDismissed('bfmr:s1>bg:k1', 10, d, 1), true);
  assert.equal(isDismissed('bfmr:s1>bg:k1', 8, d, 1), true);   // shrank
  assert.equal(isDismissed('bfmr:s1>bg:k1', 11, d, 1), true);  // grew by exactly the threshold
  assert.equal(isDismissed('bfmr:s1>bg:k1', 11.01, d, 1), false);
});

test('a different other-deal is not dismissed', () => {
  assert.equal(isDismissed('bfmr:s1>bg:other', 10, { 'bfmr:s1>bg:k1': 10 }, 1), false);
});

test('annotate marks only the dismissed pair', () => {
  const out = annotateDismissed({ 'bfmr:s1': flag(10), 'bfmr:s2': flag(10) }, { 'bfmr:s1>bg:k1': 10 }, 1);
  assert.equal(out['bfmr:s1'].dismissed, true);
  assert.equal(out['bfmr:s2'].dismissed, false);
  assert.equal(out['bfmr:s1'].pair, 'bfmr:s1>bg:k1');
});

test('dismiss and restore round trip, and junk storage parses to empty', () => {
  const d = withDismissal({}, 'a>b', 5);
  assert.deepEqual(d, { 'a>b': 5 });
  assert.deepEqual(withoutDismissal(d, 'a>b'), {});
  assert.deepEqual(parseDismissals('not json'), {});
  assert.deepEqual(parseDismissals('[1]'), {});
  assert.deepEqual(parseDismissals('{"a>b":3,"c":"x"}'), { 'a>b': 3 });
  assert.deepEqual(parseDismissals(null), {});
});

test('re-dismissing updates the remembered gap; the oldest entries are dropped past the cap', () => {
  assert.equal(withDismissal({ p: 1 }, 'p', 9).p, 9);
  let d = {};
  for (let i = 0; i < 520; i++) d = withDismissal(d, `p${i}`, 1);
  assert.equal(Object.keys(d).length, 500);
  assert.ok('p519' in d && !('p0' in d));
});

test('dismiss runs under the keyed setting lock, and the load order is sorted before any slice', () => {
  const src = readFileSync(new URL('./crossGroupIndex.ts', import.meta.url), 'utf8');
  assert.match(src, /withKeyedLock\(`setting:\$\{uid \?\? 'none'\}:\$\{DISMISS_SETTING_KEY\}`/);
  assert.match(src, /\.sort\([^\n]*slug[^\n]*\)\.slice\(0, MAX_BFMR_DEALS\)/);
  assert.match(src, /\.sort\([^\n]*\.key[^\n]*\)\.slice\(0, MAX_BG_DEALS\)/);
  assert.match(src, /entries: \[\.\.\.r\.entries\]\.sort\(byStableId\)/);
});
