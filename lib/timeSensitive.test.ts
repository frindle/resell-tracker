import test from 'node:test';
import assert from 'node:assert/strict';
import { timeSensitiveLines, daysLeftToDispute, BG_DISPUTE_WINDOW_DAYS } from './timeSensitive.ts';
import { lineLooksPrivate } from './digestPrivate.ts';

const NOW = new Date('2026-06-20T12:00:00Z');
const ago = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

test('days left count down from the window, 0 on the last day, unknown start gets the whole window', () => {
  assert.equal(daysLeftToDispute(ago(0), NOW), BG_DISPUTE_WINDOW_DAYS);
  assert.equal(daysLeftToDispute(ago(BG_DISPUTE_WINDOW_DAYS), NOW), 0);
  assert.equal(daysLeftToDispute(ago(BG_DISPUTE_WINDOW_DAYS + 1), NOW), -1);
  assert.equal(daysLeftToDispute(null, NOW), BG_DISPUTE_WINDOW_DAYS);
});

test('items are listed soonest first, past-window ones dropped, and the line passes the queue privacy check', () => {
  const lines = timeSensitiveLines([
    { orderId: 3, kind: 'cheaper_fill', since: ago(2) },
    { orderId: 1, kind: 'short_pay', since: ago(10) },
    { orderId: 2, kind: 'short_pay', since: ago(30) },
  ], NOW);
  assert.deepEqual(lines, [`ALERT Time-sensitive, soonest first: #1 short pay (${BG_DISPUTE_WINDOW_DAYS - 10}d left to dispute), #3 cheaper commitment (${BG_DISPUTE_WINDOW_DAYS - 2}d left to dispute).`]);
  assert.ok(lines.every(l => !lineLooksPrivate(l)));
});

test('a unit BigSky did not count is listed however old the scan is', () => {
  const lines = timeSensitiveLines([
    { orderId: 5, kind: 'short_count', since: ago(20), units: 1 },
    { orderId: 6, kind: 'short_count', since: ago(0), units: 2 },
    { orderId: 7, kind: 'short_pay', since: ago(20) },
  ], NOW);
  assert.deepEqual(lines, ['ALERT Time-sensitive, soonest first: #5 1 unit missing at BigSky (scanned 20d ago), #6 2 units missing at BigSky (scanned 0d ago).']);
  assert.ok(lines.every(l => !lineLooksPrivate(l)));
});

test('old short counts never push out a deadline', () => {
  const old = Array.from({ length: 5 }, (_, i) => ({ orderId: 10 + i, kind: 'short_count' as const, since: ago(40 + i), units: 1 }));
  const lines = timeSensitiveLines([...old, { orderId: 99, kind: 'short_pay', since: ago(14) }], NOW);
  assert.match(lines[0], /^ALERT Time-sensitive, soonest first: #99 short pay \(0d left to dispute\), #14 /);
});

test('nothing open gives no lines; a long list spills to a second line and then "and N more"', () => {
  assert.deepEqual(timeSensitiveLines([{ orderId: 1, kind: 'short_pay', since: ago(40) }], NOW), []);
  const many = Array.from({ length: 30 }, (_, i) => ({ orderId: 100 + i, kind: 'short_pay' as const, since: ago(1) }));
  const lines = timeSensitiveLines(many, NOW);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => Array.from(l).length <= 200 && l.startsWith('ALERT ')));
  assert.match(lines[1], / and \d+ more\.$/);
});
