import test from 'node:test';
import assert from 'node:assert/strict';
import { updateHistory, unaccountedSince, syncLogLine, parseHistory } from './feedErrorHistory.ts';
import type { FeedError } from './types.ts';

const err = (o: Partial<FeedError> = {}): FeedError => ({ code: 'act.missingdata', msg: 'm', connId: 'C1', accountId: 'A1', connName: 'Test Bank', ...o });
const d = (s: string) => new Date(`${s}T12:00:00Z`);

test('history: opens, updates lastSeenAt, clears, and prunes after 30 days', () => {
  const h1 = updateHistory([], [err()], d('2026-12-01'));
  assert.equal(h1.length, 1);
  assert.equal(h1[0].clearedAt, null);
  const h2 = updateHistory(h1, [err()], d('2026-12-03'));
  assert.equal(h2.length, 1);
  assert.equal(h2[0].firstSeenAt, d('2026-12-01').toISOString());
  assert.equal(h2[0].lastSeenAt, d('2026-12-03').toISOString());
  const h3 = updateHistory(h2, [], d('2026-12-04'));
  assert.equal(h3[0].clearedAt, d('2026-12-04').toISOString());
  const h4 = updateHistory(h3, [err()], d('2026-12-10')); // back again: a new entry, the old one kept
  assert.equal(h4.length, 2);
  assert.equal(h4.filter(h => h.clearedAt == null).length, 1);
  const h5 = updateHistory(h3, [], d('2027-01-10'));
  assert.equal(h5.length, 0);
  assert.deepEqual(parseHistory('garbage'), []);
});

test('unaccounted, bank account: balance fell 150.00, rows we hold sum to -100.00, so about 50.00 is missing', () => {
  const r = unaccountedSince({ balanceCents: 100000, date: '2026-11-01' }, { balanceCents: 85000, balanceDate: '2026-11-10' },
    [{ postedDate: '2026-11-05', amountCents: -6000, pending: false }, { postedDate: '2026-11-08', amountCents: -4000, pending: false }, { postedDate: '2026-11-09', amountCents: -999, pending: true }]);
  assert.deepEqual(r, { cents: -5000, since: '2026-11-01' });
});
test('unaccounted, credit card: owes 200.00 then 380.00; charges we hold are -130.00, so about 50.00 of charges missing', () => {
  const r = unaccountedSince({ balanceCents: -20000, date: '2026-11-01' }, { balanceCents: -38000, balanceDate: '2026-11-10' },
    [{ postedDate: '2026-11-02', amountCents: -13000, pending: false }]);
  assert.deepEqual(r, { cents: -5000, since: '2026-11-01' });
});
test('unaccounted: a payment missing shows positive; rows before the baseline and after the balance date are ignored', () => {
  const r = unaccountedSince({ balanceCents: -20000, date: '2026-11-01' }, { balanceCents: -10000, balanceDate: '2026-11-10' },
    [{ postedDate: '2026-10-30', amountCents: -777, pending: false }, { postedDate: '2026-11-12', amountCents: -555, pending: false }]);
  assert.deepEqual(r, { cents: 10000, since: '2026-11-01' });
});
test('unaccounted: nothing without a baseline, a balance, or under $1', () => {
  const cur = { balanceCents: 5000, balanceDate: '2026-11-10' };
  assert.equal(unaccountedSince(null, cur, []), null);
  assert.equal(unaccountedSince({ balanceCents: 5000, date: '2026-11-01' }, { balanceCents: null, balanceDate: null }, []), null);
  assert.equal(unaccountedSince({ balanceCents: 5000, date: '2026-11-01' }, { balanceCents: 5050, balanceDate: '2026-11-10' }, []), null);
});

test('sync log line is counts and codes only', () => {
  assert.equal(syncLogLine(17, [{ code: 'act.missingdata' }]), '[bank-sync] accounts=17 errors=1 codes=act.missingdata');
  assert.equal(syncLogLine(3, []), '[bank-sync] accounts=3 errors=0');
  assert.equal(syncLogLine(3, [{ code: 'Weird Code 12345 https://x' }, { code: 'gen.auth' }]), '[bank-sync] accounts=3 errors=2 codes=gen.auth,other');
});
