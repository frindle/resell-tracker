import test from 'node:test';
import assert from 'node:assert/strict';
import { periodDays } from './period.ts';

test('each period covers the right days, also just after New Year', () => {
  const at = (p: string, day = '2027-01-01') => Object.values(periodDays(p, day)).join(' ');
  assert.equal(at('30d'), '2026-12-03 2027-01-01');
  assert.equal(at('month'), '2027-01-01 2027-01-31');
  assert.equal(at('last-month'), '2026-12-01 2026-12-31');
  assert.equal(at('quarter'), '2027-01-01 2027-03-31');
  assert.equal(at('last-quarter'), '2026-10-01 2026-12-31');
  assert.equal(at('quarter', '2026-11-30'), '2026-10-01 2026-12-31');
  assert.equal(at('last-quarter', '2026-05-31'), '2026-01-01 2026-03-31');
  assert.equal(at('year'), '2027-01-01 2027-12-31');
  assert.equal(at('last-year'), '2026-01-01 2026-12-31');
  assert.equal(at('2026-02'), '2026-02-01 2026-02-28');
});
