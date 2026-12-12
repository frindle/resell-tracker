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

test('nothing open gives no lines; a long list spills to a second line and then "and N more"', () => {
  assert.deepEqual(timeSensitiveLines([{ orderId: 1, kind: 'short_pay', since: ago(40) }], NOW), []);
  const many = Array.from({ length: 30 }, (_, i) => ({ orderId: 100 + i, kind: 'short_pay' as const, since: ago(1) }));
  const lines = timeSensitiveLines(many, NOW);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => Array.from(l).length <= 200 && l.startsWith('ALERT ')));
  assert.match(lines[1], / and \d+ more\.$/);
});
