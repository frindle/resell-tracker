// networth.ts, on made-up accounts and loans.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { netWorth, type NwAccount, type NwBalance, type NwLoan } from './networth.ts';

const acct = (id: number, kind: string, extra: Partial<NwAccount> = {}): NwAccount => ({ id, name: `Account ${id}`, kind, hidden: false, closedOn: null, creditCardId: null, ...extra });
const bal = (accountId: number, date: string, balanceCents: number, source = 'simplefin'): NwBalance => ({ accountId, date, source, balanceCents });
const accounts = [acct(1, 'bank'), acct(2, 'credit'), acct(3, 'investment', { hidden: true })];
const balances = [bal(1, '2026-12-01', 200000), bal(2, '2026-12-01', -50000), bal(2, '2026-12-05', -30000), bal(3, '2026-12-01', 100000)];
const run = (extra: Partial<Parameters<typeof netWorth>[0]> = {}) => netWorth({ accounts, balances, loans: [], flips: new Set(), today: '2026-12-05', ...extra });
const on = (r: ReturnType<typeof netWorth>, day: string) => r.points.find(p => p.day === day);

test('assets, debt and net by day; hidden accounts count; nothing before the first balance', () => {
  const r = run();
  assert.deepEqual(on(r, '2026-12-05'), { day: '2026-12-05', assetsCents: 300000, debtCents: 30000, netCents: 270000 });
  assert.deepEqual(on(r, '2026-12-04'), { day: '2026-12-04', assetsCents: 300000, debtCents: 50000, netCents: 250000 });
  assert.equal(on(r, '2026-11-30'), undefined);
  assert.equal(r.points[0].day, '2026-12-01');
  assert.deepEqual(r.accounts.map(a => [a.id, a.balanceCents, a.asset]), [[1, 200000, true], [2, -30000, false], [3, 100000, true]]);
});

test('a card with a positive balance is suspect until flipped', () => {
  const plus = [...balances, bal(2, '2026-12-05', 20000, 'manual')];
  const r = run({ balances: plus });
  assert.deepEqual(r.suspectSignAccountIds, [2]);
  assert.deepEqual([on(r, '2026-12-05')?.assetsCents, on(r, '2026-12-05')?.debtCents], [320000, 0]);
  const f = run({ balances: plus, flips: new Set([2]) });
  assert.deepEqual(f.suspectSignAccountIds, []);
  assert.deepEqual([on(f, '2026-12-05')?.assetsCents, on(f, '2026-12-05')?.debtCents], [300000, 20000]);
});

test('same-day balances: manual beats simplefin beats ofx; a closed account stops counting', () => {
  const r = run({ balances: [bal(1, '2026-12-05', 111, 'ofx'), bal(1, '2026-12-05', 222, 'manual'), bal(1, '2026-12-05', 333, 'simplefin')] });
  assert.equal(r.accounts[0].balanceCents, 222);
  const c = run({ accounts: [acct(1, 'bank', { closedOn: '2026-12-03' })], balances: [bal(1, '2026-12-01', 5000)] });
  assert.deepEqual([on(c, '2026-12-03')?.assetsCents, on(c, '2026-12-04')?.assetsCents, c.accounts.length], [5000, 0, 0]);
});

test('loans: a card loan on a linked card is skipped; installments count from funding; lines use the last statement', () => {
  const loan = (id: number, extra: Partial<NwLoan>): NwLoan => ({ id, name: `Loan ${id}`, kind: 'installment', cardId: null, principalCents: 120000, aprPercent: 0, termMonths: 12, startDate: new Date(2026, 11, 3, 12), firstPaymentDate: new Date(2027, 0, 3, 12), originationFeeCents: 0, entries: [], ...extra });
  const statement = (day: number, balanceCents: number) => ({ kind: 'statement', postedAt: new Date(2026, 11, day, 12), interestCents: 0, feeCents: 0, principalCents: 0, balanceCents, periodIndex: null });
  const r = run({
    accounts: [acct(1, 'bank', { creditCardId: 9 })],
    balances: [bal(1, '2026-12-01', 1000)],
    loans: [loan(1, {}), loan(2, { kind: 'card', cardId: 9, entries: [statement(2, 7000)] }), loan(3, { kind: 'line', cardId: null, entries: [statement(2, 4000), statement(4, 2500)] }), loan(4, { kind: 'line' })],
  });
  assert.deepEqual(r.loans.map(l => [l.id, l.balanceCents]), [[1, 120000], [3, 2500], [4, null]]); // no statement yet: unknown, not zero
  assert.equal(on(r, '2026-12-02')?.debtCents, 4000);
  assert.equal(on(r, '2026-12-03')?.debtCents, 124000);
});

test('no balances at all gives no points and no throw', () => {
  const r = run({ balances: [] });
  assert.deepEqual([r.points, r.accounts, r.suspectSignAccountIds], [[], [], []]);
});

test('only the last maxDays days are returned', () => {
  assert.equal(run({ maxDays: 3 }).points.length, 3);
});
