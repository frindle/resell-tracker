import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utilityAutoPicks, powerBalance } from './utility.ts';
import { desiredBankEntries } from '../bankPostings.ts';
import { desiredTallyEntry } from '../tally.ts';
import { moveRefusal } from './moves.ts';

const row = (id: number, amountCents: number, description: string, accountId = 1) => ({ id, accountId, amountCents, description });
const mapped = new Set([1]);

test('auto rule: only a debit on a mapped account whose text names the (synthetic) payee', () => {
  const txns = [
    row(1, -4200, 'CHECK 1042 ACME POWER CO'), row(2, -900, 'acme  power co BILL PAY'), row(3, 5000, 'ACME POWER CO REFUND'),
    row(4, -700, 'OTHER STORE'), row(5, -800, 'ACME POWER CO', 2), row(6, -600, 'ACME POWER CO'),
  ];
  assert.deepEqual(utilityAutoPicks(txns, { payee: 'Acme Power Co', mappedIds: mapped, skip: new Set([6]) }), [1, 2]);
  assert.deepEqual(utilityAutoPicks(txns, { payee: null, mappedIds: mapped, skip: new Set() }), []);
  assert.deepEqual(utilityAutoPicks(txns, { payee: ' ', mappedIds: mapped, skip: new Set() }), []);
});

test('the utility action is a debit on a mapped account', () => {
  assert.equal(moveRefusal('utility', -4200, true), null);
  assert.equal(moveRefusal('utility', 4200, true)?.status, 400);
  assert.equal(moveRefusal('utility', -4200, false)?.status, 409);
});

test('payment posting: Dr Utilities payable / Cr the bank account', () => {
  const out = desiredBankEntries({
    rows: [{ id: 9, accountId: 1, postedDate: '2027-02-10', amountCents: -4200, pending: false, description: 'CHECK 1042 ACME POWER CO' }],
    links: [{ txnId: 9, kind: 'utility', refId: 0, amountCents: 4200 }],
    accounts: [{ id: 1, creditCardId: null, ledgerAccountId: 77 }], orderDays: new Map(), goLive: '2027-01-01',
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].lines.length, 2);
  assert.ok(out[0].lines.some(l => l.account === 'utilities_payable' && l.amountCents === 4200));
  assert.equal(out[0].lines.reduce((n, l) => n + l.amountCents, 0), 0);
  // before go-live nothing posts, same as the other row actions
  assert.equal(desiredBankEntries({
    rows: [{ id: 9, accountId: 1, postedDate: '2026-12-10', amountCents: -4200, pending: false, description: 'x' }],
    links: [{ txnId: 9, kind: 'utility', refId: 0, amountCents: 4200 }],
    accounts: [{ id: 1, creditCardId: null, ledgerAccountId: 77 }], orderDays: new Map(), goLive: '2027-01-01',
  }).length, 0);
});

test('tally: metered power is credited to Utilities payable, not Due to owner', () => {
  const e = desiredTallyEntry({ month: '2027-01', final: true, hash: 'h', machines: [{ machine_id: 'm1', power_cost_cents: 1500 }] });
  const l = e[0].lines;
  assert.deepEqual(l.map(x => [x.account, x.amountCents]), [['exp_utilities', 1500], ['utilities_payable', -1500]]);
});

test('balance: owed minus paid carries across months, including a payment in a month with no bill', () => {
  const r = powerBalance(new Map([['2027-01', 1500], ['2027-02', 2000]]), new Map([['2027-02', 1000], ['2027-03', 2500]]));
  assert.deepEqual(r.map(m => [m.month, m.owedCents, m.paidCents, m.balanceCents]), [
    ['2027-01', 1500, 0, 1500], ['2027-02', 2000, 1000, 2500], ['2027-03', 0, 2500, 0],
  ]);
});
