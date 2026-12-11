import test from 'node:test';
import assert from 'node:assert/strict';
import { pacificToUtc, zonedToUtc } from './pacificTime.ts';

test('pacificToUtc: winter is UTC-8, summer UTC-7', () => {
  assert.equal(pacificToUtc(2026, 12, 20, 23, 59, 59)?.toISOString(), '2026-12-21T07:59:59.000Z');
  assert.equal(pacificToUtc(2026, 7, 4, 12, 0, 0)?.toISOString(), '2026-07-04T19:00:00.000Z');
});

test('pacificToUtc: around the 2026 spring-forward (Mar 8) and fall-back (Nov 1)', () => {
  assert.equal(pacificToUtc(2026, 3, 8, 1, 59, 0)?.toISOString(), '2026-03-08T09:59:00.000Z');
  assert.equal(pacificToUtc(2026, 3, 8, 3, 0, 0)?.toISOString(), '2026-03-08T10:00:00.000Z');
  assert.equal(pacificToUtc(2026, 11, 1, 3, 0, 0)?.toISOString(), '2026-11-01T11:00:00.000Z');
});

test('pacificToUtc: an impossible date is null', () => {
  assert.equal(pacificToUtc(2026, 2, 30), null);
  assert.equal(pacificToUtc(2026, 13, 1), null);
  assert.equal(pacificToUtc(2026, 1, 1, 24), null);
});

test('zonedToUtc: PT, ET and fixed abbreviations', () => {
  assert.equal(zonedToUtc('PT', 2026, 11, 29, 8, 45, 59)?.toISOString(), '2026-11-29T16:45:59.000Z');
  assert.equal(zonedToUtc('ET', 2026, 11, 29, 11, 45, 59)?.toISOString(), '2026-11-29T16:45:59.000Z');
  assert.equal(zonedToUtc('ET', 2026, 7, 1, 0, 30, 0)?.toISOString(), '2026-07-01T04:30:00.000Z');
  assert.equal(zonedToUtc('utc', 2026, 11, 29, 1, 0, 0)?.toISOString(), '2026-11-29T01:00:00.000Z');
  assert.equal(zonedToUtc('CST', 2026, 12, 1, 12, 0, 0)?.toISOString(), '2026-12-01T18:00:00.000Z');
  assert.equal(zonedToUtc('XYZ', 2026, 12, 1), null);
});
