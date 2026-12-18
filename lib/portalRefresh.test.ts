import test from 'node:test';
import assert from 'node:assert/strict';
import { ageLabel, inFlightPortalRefresh, isRateStale, portalRefreshPayload, rateAgeDays, shouldQueuePortalRefresh, type PortalRefreshRow } from './portalRefresh.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 4);
const row = (status: string, ageMs: number): PortalRefreshRow => ({ status, createdAt: NOW - ageMs, updatedAt: NOW - ageMs });

test('payload is the sorted, de-duplicated merchant list', () => {
  assert.deepEqual(portalRefreshPayload(['Walmart', ' Best Buy ', 'Walmart', '']), { merchants: ['Best Buy', 'Walmart'] });
});

test('queues when there never was one, but not without merchants', () => {
  assert.equal(shouldQueuePortalRefresh(NOW, ['Walmart'], null, false), true);
  assert.equal(shouldQueuePortalRefresh(NOW, [], null, false), false);
});

test('daily after a finished one; a day after a failed one; never while one is out', () => {
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], row('done', 23 * 3_600_000), false), false);
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], row('done', DAY), false), true);
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], row('failed', 2 * 3_600_000), false), false);
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], row('failed', DAY), false), true);
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], row('done', 30 * DAY), true), false);
});

test('in flight: pending, or running touched recently; a dead running row does not count', () => {
  assert.equal(inFlightPortalRefresh(NOW, [row('pending', 5 * DAY)]), true);
  assert.equal(inFlightPortalRefresh(NOW, [row('running', 60_000)]), true);
  assert.equal(inFlightPortalRefresh(NOW, [row('running', 2 * 3_600_000)]), false);
  assert.equal(inFlightPortalRefresh(NOW, [row('done', 0)]), false);
});

test('age in whole days, stale past 7, labels', () => {
  assert.equal(rateAgeDays(new Date(NOW - 3.5 * DAY).toISOString(), NOW), 3);
  assert.equal(rateAgeDays(NOW + DAY, NOW), 0);
  assert.equal(rateAgeDays('junk', NOW), null);
  assert.equal(rateAgeDays(null, NOW), null);
  assert.equal(isRateStale(7), false);
  assert.equal(isRateStale(8), true);
  assert.equal(isRateStale(null), false);
  assert.equal(ageLabel(0), 'today');
  assert.equal(ageLabel(1), '1 day ago');
  assert.equal(ageLabel(110), '110 days ago');
});

test('a running row past the in-flight window counts as failed: retry after a day, not a week', () => {
  const dead = { status: 'running', createdAt: NOW - 2 * DAY, updatedAt: NOW - 2 * 3_600_000 };
  assert.equal(inFlightPortalRefresh(NOW, [dead]), false);
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], dead, false), true);
  const day = { status: 'running', createdAt: NOW - DAY, updatedAt: NOW - DAY };
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], day, false), true);
  const fresh = { status: 'running', createdAt: NOW - 2 * DAY, updatedAt: NOW - 60_000 };
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], fresh, false), false, 'a live running row still waits');
  const recent = { status: 'running', createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000 };
  assert.equal(shouldQueuePortalRefresh(NOW, ['W'], recent, false), false, 'dead but under a day old: not yet');
});
