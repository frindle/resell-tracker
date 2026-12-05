import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interestAccountKey, interestBusiness, interestAutoPicks, interestAccountIds, INTEREST_TEXT, containsWord, namesOtherAccount } from './interest.ts';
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
