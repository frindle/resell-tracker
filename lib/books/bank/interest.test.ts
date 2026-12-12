import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interestSide, effectiveInterest, historyOf, planInterest, type InterestAccount, interestAccountKey, interestBusiness, interestAutoPicks, interestAccountIds, INTEREST_TEXT, containsWord, namesOtherAccount } from './interest.ts';
import { desiredBankEntries } from '../bankPostings.ts';
import { CHART_BY_KEY } from '../chart.ts';
import type { LineInput } from '../types.ts';

test('the business picks the interest income account; unknown or unset falls back to shared', () => {
  assert.equal(interestAccountKey('resell'), 'interest_resell');
  assert.equal(interestAccountKey('darkbloom'), 'interest_darkbloom');
  assert.equal(interestAccountKey('shared'), 'interest_income');
  assert.equal(interestAccountKey(null), 'interest_income');
  assert.equal(interestAccountKey('whatever'), 'interest_income');
  assert.equal(interestBusiness(undefined), 'shared');
  for (const k of ['interest_resell', 'interest_darkbloom', 'interest_income']) assert.match(CHART_BY_KEY.get(k)!.name, /Schedule B/);
  assert.equal(CHART_BY_KEY.get('interest_resell')!.business, 'resell');
  assert.equal(CHART_BY_KEY.get('interest_darkbloom')!.business, 'darkbloom');
});

const post = (business: string | null) => desiredBankEntries({
  rows: [{ id: 1, accountId: 7, postedDate: '2027-02-01', amountCents: 1234, pending: false, description: 'Interest paid' }],
  links: [{ txnId: 1, kind: 'interest', refId: 0, amountCents: 1234 }],
  accounts: [{ id: 7, creditCardId: null, ledgerAccountId: 70, business }],
  orderDays: new Map(), goLive: '2027-01-01',
});

test('an interest link posts to the account of the bank account business, with the line tagged to it', () => {
  for (const [biz, key] of [['resell', 'interest_resell'], ['darkbloom', 'interest_darkbloom'], ['shared', 'interest_income'], [null, 'interest_income']] as const) {
    const e = post(biz);
    assert.equal(e.length, 1);
    assert.deepEqual(e[0].lines.map(l => [l.account, l.amountCents]), [[70, 1234], [key, -1234]]);
    assert.equal(e[0].lines[1].business, biz ?? 'shared');
  }
});

test('changing the business changes the entry content, so the reconciler replaces it', async () => {
  const { hashEntry } = await import('../desired.ts');
  assert.notEqual(hashEntry(post('resell')[0]), hashEntry(post('darkbloom')[0]));
  assert.notEqual(hashEntry(post('shared')[0]), hashEntry(post('resell')[0]));
});

test('interest text', () => {
  for (const d of ['INTEREST PAID', 'Monthly Interest Payment', 'Interest Earned', 'INTEREST CREDIT', 'INT PYMT 0227', 'Int Pd', 'INT PAID']) assert.ok(INTEREST_TEXT.test(d), d);
  for (const d of ['Interesting Books', 'PAYMENT THANK YOU', 'POINTS', 'international transfer', 'dividend credit', 'HIGH INTEREST SAVINGS', 'INTEREST', 'INTEREST SAVINGS', 'INTEREST CHARGE', 'INTEREST CHARGE REVERSAL']) assert.ok(!INTEREST_TEXT.test(d), d);
});

const t = (id: number, accountId: number, amountCents: number, description = 'Interest paid') => ({ id, accountId, amountCents, description });
const opts = (o: Partial<Parameters<typeof interestAutoPicks>[1]> = {}) => ({ mappedIds: new Set([1]), skip: new Set<number>(), declinedAccountIds: new Set<number>(), ...o });

test('auto picks: an interest credit on a mapped account', () => {
  assert.deepEqual(interestAutoPicks([t(1, 1, 500), t(2, 1, 500, 'Coffee')], opts()), [1]);
});
test('auto picks: skipped on an unmapped account, a debit, a ruled / undone row, or a declined account', () => {
  assert.deepEqual(interestAutoPicks([t(1, 2, 500)], opts()), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, -500)], opts()), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, 500)], opts({ skip: new Set([1]) })), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, 500)], opts({ declinedAccountIds: new Set([1]) })), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, 500)], opts({ declinedAccountIds: new Set([2]) })), [1]);
});

test('the entry hash reads the business and the account of each line (a change of either replaces the entry)', async () => {
  const { hashEntry } = await import('../desired.ts');
  const line = (account: string | number, business?: 'resell' | 'darkbloom'): LineInput => ({ account, amountCents: 100, ...(business ? { business } : {}) });
  const e = (...lines: LineInput[]) => ({ date: '2027-02-01', lines });
  assert.notEqual(hashEntry(e(line('interest_income', 'resell'))), hashEntry(e(line('interest_income', 'darkbloom'))));
  assert.notEqual(hashEntry(e(line('interest_income', 'resell'))), hashEntry(e(line('interest_income'))));
  assert.notEqual(hashEntry(e(line(70, 'resell'))), hashEntry(e(line(71, 'resell'))));
  assert.equal(hashEntry(e(line(70, 'resell'))), hashEntry(e(line(70, 'resell'))));
});

test('interest accounts: asset ledger, no card link, no card last 4', () => {
  const a = (id: number, o: Partial<{ last4: string | null; creditCardId: number | null; ledgerAccountId: number | null }> = {}) => ({ id, last4: null, creditCardId: null, ledgerAccountId: 10 + id, ...o });
  const assets = new Set([11, 12, 13, 14]);
  const got = interestAccountIds([a(1), a(2, { creditCardId: 5 }), a(3, { last4: '4242' }), a(4, { ledgerAccountId: null }), a(5, { ledgerAccountId: 99 }), a(6, { last4: '1111', ledgerAccountId: 14 })], new Set(['4242']), assets);
  assert.deepEqual([...got].sort(), [1, 6]);
});

test('auto picks: a transfer-looking row never links as interest, even when its text has an interest phrase', () => {
  for (const d of ['ONLINE TRANSFER FROM HIGH INTEREST SAVINGS', 'XFER INTEREST PAID', 'INTEREST PAID FROM SAVINGS', 'ZELLE INTEREST PAID', 'INTEREST PAID ACCT 9876', 'ACH TRANSFER INTEREST EARNED', 'INTEREST PAID x1234'])
    assert.deepEqual(interestAutoPicks([t(1, 1, 500000, d)], opts()), [], d);
});
test('auto picks: a row naming another of the user accounts (name or last 4) stays open; the row own account name does not exclude it', () => {
  const accounts = [{ id: 1, name: 'Everyday Checking', last4: null }, { id: 2, name: 'Reserve Savings', last4: '7788' }];
  assert.deepEqual(interestAutoPicks([t(1, 1, 2500, 'INTEREST PAID RESERVE SAVINGS')], opts({ accounts })), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, 2500, 'INTEREST PAID 7788')], opts({ accounts })), []);
  assert.deepEqual(interestAutoPicks([t(1, 1, 2500, 'INTEREST PAID EVERYDAY CHECKING')], opts({ accounts })), [1]);
});
test('auto picks: ambiguous text (the word interest alone, or inside a name) stays open', () => {
  assert.deepEqual(interestAutoPicks([t(1, 1, 2500, 'INTEREST'), t(2, 1, 2500, 'CHECKING INTEREST SAVINGS')], opts()), []);
});
test('auto picks: a dividend credit is not interest (Schedule B Part II) and stays open', () => {
  assert.deepEqual(interestAutoPicks([t(1, 1, 2500, 'DIVIDEND'), t(2, 1, 2500, 'DIVIDEND PAID'), t(3, 1, 2500, 'Brokerage dividend credit')], opts()), []);
});

test('namesOtherAccount matches another account name only as a whole word, regex characters taken literally', () => {
  const accts = [{ id: 1, name: 'Checking', last4: null }, { id: 2, name: 'High Yield', last4: null }, { id: 3, name: 'Savings (2)', last4: null }, { id: 4, name: 'a.b*', last4: null }];
  assert.ok(namesOtherAccount('INTEREST PAID HIGH YIELD', 1, accts));
  assert.ok(!namesOtherAccount('INTEREST PAID HIGH YIELDS', 1, accts));
  assert.ok(!namesOtherAccount('INTEREST PAID HIGH YIELD', 2, accts));             // its own name
  assert.ok(namesOtherAccount('interest paid savings (2)', 1, accts));
  assert.ok(!namesOtherAccount('interest paid savings 2', 1, accts));
  assert.ok(!namesOtherAccount('interest paid axb', 1, accts));                     // "." is not a wildcard
  assert.ok(namesOtherAccount('interest paid a.b*', 1, accts));
  assert.ok(containsWord('x checking', 'checking') && containsWord('checking', 'checking') && !containsWord('checking2', 'checking') && !containsWord('rechecking checking_1', 'checking'));
  assert.ok(containsWord('rechecking checking', 'checking'));                       // a later whole-word hit counts
});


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
