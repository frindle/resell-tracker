import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desiredBankEntries } from '../bankPostings.ts';
import { MOVE_ACTIONS, MOVE_ACCOUNT, MOVE_MEMO, isMove, moveRefusal } from './moves.ts';

test('isMove accepts only the move actions', () => {
  for (const a of MOVE_ACTIONS) assert.equal(isMove(a), true);
  for (const a of ['accept', 'cost', 'personal', '', 'Darkbloom']) assert.equal(isMove(a), false);
});

test('credits: a Darkbloom payout and interest need a credit', () => {
  for (const a of ['darkbloom', 'interest', 'cash_back'] as const) {
    assert.equal(moveRefusal(a, 5000, true), null);
    assert.equal(moveRefusal(a, -5000, true)?.status, 400);
    assert.equal(moveRefusal(a, 0, true)?.status, 400);
  }
});

test('debits: a Darkbloom top-up and cost need a debit', () => {
  for (const a of ['darkbloom_topup', 'darkbloom_cost'] as const) {
    assert.equal(moveRefusal(a, -5000, true), null);
    assert.equal(moveRefusal(a, 5000, true)?.status, 400);
    assert.equal(moveRefusal(a, 0, true)?.status, 400);
  }
});

test('an account not in the books is refused with 409, after the sign check', () => {
  assert.equal(moveRefusal('darkbloom', 5000, false)?.status, 409);
  assert.equal(moveRefusal('darkbloom_topup', -5000, false)?.status, 409);
  assert.equal(moveRefusal('darkbloom', -5000, false)?.status, 400);
});

test('each action posts against its own fixed ledger account with a memo', () => {
  assert.deepEqual(MOVE_ACCOUNT, { darkbloom: 'darkbloom_balance', darkbloom_topup: 'owner_contributions', darkbloom_cost: 'due_to_owner', interest: 'interest_income', cash_back: 'other_income', utility: 'utilities_payable' });
  for (const a of MOVE_ACTIONS) assert.ok(MOVE_MEMO[a].length > 0);
  assert.equal(new Set(Object.values(MOVE_ACCOUNT)).size, MOVE_ACTIONS.length);
});

test('cash back with no order: Dr the bank account / Cr Other income, on the resale side', () => {
  const out = desiredBankEntries({
    rows: [{ id: 9, accountId: 1, postedDate: '2027-02-10', amountCents: 10000, pending: false, description: 'From PAYPAL' }],
    links: [{ txnId: 9, kind: 'cash_back', refId: 0, amountCents: 10000 }],
    accounts: [{ id: 1, creditCardId: null, ledgerAccountId: 77 }], orderDays: new Map(), goLive: '2027-01-01',
  });
  assert.deepEqual(out.map(e => e.lines.map(l => [l.account, l.amountCents, l.business])), [[[77, 10000, 'shared'], ['other_income', -10000, 'resell']]]);
});
