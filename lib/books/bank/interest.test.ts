import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interestSide, effectiveInterest, historyOf, planInterest, type InterestAccount } from './interest.ts';

const bank = { savings: false, card: false }, savings = { savings: true, card: false }, card = { savings: false, card: true };

test('detects the live interest credits, whole text only', () => {
  for (const d of ['Interest Earned', 'Interest earned', 'INTEREST PAYMENT', 'Interest Paid', 'CHECKING INTEREST']) assert.equal(interestSide(d, 96, bank), 'credit', d);
  assert.equal(interestSide('Dividend Earned', 512, savings), 'credit');
});

test('look-alikes never match', () => {
  for (const d of ['Interest Capital LLC', 'ACH: Interest Rate Hedge Co', 'Disinterest Group', 'POS Interest Wine Bar', 'Interest Earned Refund Reversal Fee', 'Mortgage interest payment to lender'])
    assert.equal(interestSide(d, 500, bank), null, d);
  assert.equal(interestSide('Dividend Earned', 512, bank), null); // a dividend is interest on a savings account only
  assert.equal(interestSide('Interest Earned', -96, bank), null); // wrong sign
  assert.equal(interestSide('Interest Earned', 96, card), null); // a card's credit is not interest income
});

test('detects a card interest charge, and only on a card debit', () => {
  for (const d of ['INTEREST CHARGE', 'Interest Charged', 'PURCHASE INTEREST CHARGE', 'Interest Charge on Purchases']) assert.equal(interestSide(d, -2500, card), 'debit', d);
  assert.equal(interestSide('INTEREST CHARGE', -2500, bank), null);
  assert.equal(interestSide('Interest Charge Dispute Credit', -2500, card), null);
  assert.equal(interestSide('INTEREST CHARGE', 2500, card), null);
});

const acct = (o: Partial<InterestAccount> = {}): InterestAccount => ({ id: 1, name: 'Checking', card: false, mapped: true, personalLedger: false, stored: null, history: null, ...o });

test('the default follows history, then the mapping, else ask', () => {
  assert.deepEqual(effectiveInterest(acct({ history: 'personal' })), { mode: 'personal', source: 'history' });
  assert.deepEqual(effectiveInterest(acct({ history: 'business', personalLedger: true })), { mode: 'business', source: 'history' });
  assert.deepEqual(effectiveInterest(acct()), { mode: 'business', source: 'mapping' });
  assert.deepEqual(effectiveInterest(acct({ personalLedger: true })), { mode: 'personal', source: 'mapping' });
  assert.deepEqual(effectiveInterest(acct({ mapped: false })), { mode: 'ask', source: 'none' });
  assert.deepEqual(effectiveInterest(acct({ stored: 'ask', history: 'personal' })), { mode: 'ask', source: 'setting' });
});

test('history reads the links of an earlier row', () => {
  assert.equal(historyOf(['interest']), 'business');
  assert.equal(historyOf(['cost']), 'business');
  assert.equal(historyOf(['personal']), 'personal');
  assert.equal(historyOf(['order_charge']), null);
});

test('plan: business, personal and ask on a credit and on a debit', () => {
  const rows = [
    { id: 1, accountId: 1, amountCents: 96, description: 'Interest Earned' },
    { id: 2, accountId: 2, amountCents: 96, description: 'Interest Earned' },
    { id: 3, accountId: 3, amountCents: 96, description: 'Interest Earned' },
    { id: 4, accountId: 4, amountCents: -900, description: 'INTEREST CHARGE' },
    { id: 5, accountId: 5, amountCents: -900, description: 'INTEREST CHARGE' },
    { id: 6, accountId: 6, amountCents: -900, description: 'INTEREST CHARGE' },
    { id: 7, accountId: 1, amountCents: 96, description: 'Interest Capital LLC' },
  ];
  const accounts = new Map<number, InterestAccount>([
    [1, acct({ id: 1, stored: 'business' })], [2, acct({ id: 2, stored: 'personal' })], [3, acct({ id: 3, stored: 'ask' })],
    [4, acct({ id: 4, card: true, stored: 'business' })], [5, acct({ id: 5, card: true, stored: 'personal' })], [6, acct({ id: 6, card: true, stored: 'ask' })],
  ]);
  assert.deepEqual(planInterest(rows, accounts), [
    { txnId: 1, action: 'interest' }, { txnId: 2, action: 'personal' }, { txnId: 4, action: 'cost' }, { txnId: 5, action: 'personal' },
  ]);
  // business on an account that is not in the books waits for the user
  assert.deepEqual(planInterest([rows[0]], new Map([[1, acct({ stored: 'business', mapped: false })]])), []);
});
