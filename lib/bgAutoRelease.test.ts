import test from 'node:test';
import assert from 'node:assert/strict';
import { planAutoRelease, poolCuts, type PoolMember, parseWindowHours, autoReleaseOn, parseBgDateTime, DEFAULT_WINDOW_HOURS, type AutoReleaseInput } from './bgAutoRelease.ts';

const CREATED = new Date('2026-11-10T00:00:00Z');
const at = (hours: number) => new Date(CREATED.getTime() + hours * 3_600_000);
const base = (over: Partial<AutoReleaseInput> = {}): AutoReleaseInput => ({
  status: 'ACTIVE', editable: true, dealActive: true, count: 3, fulfilled: 0, linkedLive: 0,
  created: CREATED, expiry: new Date('2026-12-31T00:00:00Z'), now: at(20), warnedAt: null, ...over,
});

test('the default window is the 320 hours BG states when a commitment is saved', () => {
  assert.equal(DEFAULT_WINDOW_HOURS, 320);
});

test('nothing to do when every unit is backed', () => {
  assert.deepEqual(planAutoRelease(base({ linkedLive: 3, now: at(315) })), { kind: 'none' });
  assert.deepEqual(planAutoRelease(base({ fulfilled: 3, now: at(315) })), { kind: 'none' });
});

test('default window: nothing early, warn a day before, release 6h before the lock', () => {
  assert.deepEqual(planAutoRelease(base({ now: at(200) })), { kind: 'none' });
  assert.deepEqual(planAutoRelease(base({ now: at(289) })), { kind: 'none' });
  assert.deepEqual(planAutoRelease(base({ now: at(290) })), { kind: 'warn', from: 3, to: 0, releaseAt: at(314) });
  assert.deepEqual(planAutoRelease(base({ now: at(314) })), { kind: 'release', from: 3, to: 0 });
});

test('a custom window moves both', () => {
  const w = { windowHours: 72 };
  assert.deepEqual(planAutoRelease(base({ ...w, now: at(40) })), { kind: 'none' });
  assert.equal(planAutoRelease(base({ ...w, now: at(43) })).kind, 'warn');
  assert.equal(planAutoRelease(base({ ...w, now: at(66) })).kind, 'release');
});

test('an expiry earlier than the window moves the release time', () => {
  // Expiry day starts 100h after creation, so release is at 76h (a day before) instead of 314h.
  const expiry = at(100);
  assert.equal(planAutoRelease(base({ expiry, now: at(51) })).kind, 'none');
  assert.equal(planAutoRelease(base({ expiry, now: at(52) })).kind, 'warn');
  assert.equal(planAutoRelease(base({ expiry, now: at(76) })).kind, 'release');
});

test('a tracking deadline earlier than the window moves the release time', () => {
  // Tracking must be linked by 72h after creation: release at 66h, warning from 42h.
  const t = { trackingDeadline: at(72) };
  assert.equal(planAutoRelease(base({ ...t, now: at(41) })).kind, 'none');
  assert.deepEqual(planAutoRelease(base({ ...t, now: at(42) })), { kind: 'warn', from: 3, to: 0, releaseAt: at(66) });
  assert.deepEqual(planAutoRelease(base({ ...t, now: at(66) })), { kind: 'release', from: 3, to: 0 });
  // Still planned from the deadline when the creation time is missing.
  assert.equal(planAutoRelease(base({ ...t, created: null, now: at(66) })).kind, 'release');
});

test('past the tracking deadline BG locks the count, whatever editable says', () => {
  assert.deepEqual(planAutoRelease(base({ trackingDeadline: at(72), trackingExpired: true, now: at(80) })), { kind: 'skip', reason: 'tracking deadline passed' });
});

test('warns only once', () => {
  assert.deepEqual(planAutoRelease(base({ now: at(300), warnedAt: at(290) })), { kind: 'none' });
  assert.equal(planAutoRelease(base({ now: at(314), warnedAt: at(290) })).kind, 'release');
});

test('partially fulfilled keeps the fulfilled units', () => {
  assert.deepEqual(planAutoRelease(base({ count: 6, fulfilled: 4, status: 'PARTIALLY FULFILLED', now: at(314) })), { kind: 'release', from: 6, to: 4 });
});

test('linked units above fulfilled win', () => {
  assert.deepEqual(planAutoRelease(base({ count: 6, fulfilled: 1, linkedLive: 4, now: at(314) })), { kind: 'release', from: 6, to: 4 });
});

test('skips when BG would not or should not be edited', () => {
  assert.deepEqual(planAutoRelease(base({ editable: false, now: at(314) })), { kind: 'skip', reason: 'not editable' });
  assert.deepEqual(planAutoRelease(base({ status: 'VOIDED', now: at(314) })), { kind: 'skip', reason: 'status VOIDED' });
  assert.deepEqual(planAutoRelease(base({ dealActive: false, now: at(314) })), { kind: 'skip', reason: 'deal closed' });
  assert.deepEqual(planAutoRelease(base({ created: null, now: at(314) })), { kind: 'skip', reason: 'no creation time' });
});

test('settings parsing', () => {
  assert.equal(autoReleaseOn(undefined), true);
  assert.equal(autoReleaseOn('false'), false);
  assert.equal(autoReleaseOn('no'), true);
  assert.equal(parseWindowHours(undefined), 320);
  assert.equal(parseWindowHours('72'), 72);
  assert.equal(parseWindowHours('0'), 320);
  assert.equal(parseWindowHours('721'), 320);
  assert.equal(parseWindowHours('1.5'), 320);
  assert.equal(parseWindowHours('abc'), 320);
});

test('BG date parsing', () => {
  assert.equal(parseBgDateTime('06-22-2026, 08:50:27')?.toISOString(), '2026-06-22T08:50:27.000Z');
  assert.equal(parseBgDateTime('06-22-2026')?.toISOString(), '2026-06-22T00:00:00.000Z');
  assert.equal(parseBgDateTime('nope'), null);
});

const pm = (key: number, over: Partial<PoolMember> = {}): PoolMember => ({
  key, open: true, count: 2, fulfilled: 0, price: 10, created: at(key), due: false, ...over,
});

test('pool: links on a sibling keep a due commitment', () => {
  const cuts = poolCuts([pm(1, { count: 2, due: true }), pm(2, { count: 1, created: at(5) })], 3);
  assert.equal(cuts.get(1), 0);
});

test('pool: a true surplus is cut from the due commitment only', () => {
  const cuts = poolCuts([pm(1, { count: 3, due: true }), pm(2, { count: 2 })], 2);
  assert.equal(cuts.get(1), 3);
  assert.equal(cuts.has(2), false);
});

test('pool: units a fulfilled sibling already absorbed lower the need', () => {
  const closed = pm(2, { open: false, count: 2, fulfilled: 2 });
  assert.equal(poolCuts([pm(1, { count: 3, due: true }), closed], 3).get(1), 2);
  assert.equal(poolCuts([pm(1, { count: 3, due: true })], 3).get(1), 0);
});

test('pool: with two due in one run the cheaper is cut first, then the older', () => {
  const dear = pm(1, { count: 2, price: 12, due: true });
  const cheap = pm(2, { count: 2, price: 9, due: true, created: at(9) });
  const cuts = poolCuts([dear, cheap], 2);
  assert.equal(cuts.get(2), 2);
  assert.equal(cuts.get(1), 0);
  const older = pm(3, { count: 2, due: true, created: at(1) });
  const newer = pm(4, { count: 2, due: true, created: at(8) });
  const tie = poolCuts([newer, older], 2);
  assert.equal(tie.get(3), 2);
  assert.equal(tie.get(4), 0);
});

test("pool: never cuts below a commitment's own fulfilled", () => {
  assert.equal(poolCuts([pm(1, { count: 5, fulfilled: 2, due: true })], 0).get(1), 3);
  const sib = poolCuts([pm(1, { count: 4, fulfilled: 3, due: true }), pm(2, { count: 4, fulfilled: 1 })], 0);
  assert.equal(sib.get(1), 1);
});

test('pool: closed credit counts only up to the linked units that have tracking', () => {
  const closed = pm(2, { open: false, count: 2, fulfilled: 2 });
  // 3 linked, only 1 shipped: BG's 2 credited units cannot be those linked ones, so all 3 stay needed
  assert.equal(poolCuts([pm(1, { count: 3, due: true }), closed], 3, 1).get(1), 1);
});
