// Card payments with no card-side row: suggestion, auto-accept rule, refusals, postings. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { suggestCardPayments, cardSideOfPayments, cardAccountIdOf, cardPaymentAuto, cardPaymentRefusal, normDesc, saysCardCreditPayment, type CpAccount, type CpCardRow, type CpLearned, type CpRow } from './cardPayments.ts';
import { desiredBankEntries, type BankAcctForBooks } from '../bankPostings.ts';
import { linkBody, acceptOptions } from './acceptOptions.ts';

const accounts: CpAccount[] = [
  { id: 1, creditCardId: null, names: ['Checking'] },
  { id: 2, creditCardId: 7, names: ['Account 1111', 'Zephyr Rewards Visa'] },
  { id: 3, creditCardId: 8, names: ['Account 2222', 'Quartz Business Card'] },
];
const pay = (id: number, postedDate: string, description: string, amountCents = -50000, accountId = 1): CpRow => ({ id, accountId, postedDate, amountCents, description });
const cardRows = (first: string, extra: CpCardRow[] = []): CpCardRow[] => [{ accountId: 2, postedDate: first, amountCents: -1200, open: false }, { accountId: 3, postedDate: '2027-01-01', amountCents: -900, open: false }, ...extra];
const run = (rows: CpRow[], o: { cardRows?: CpCardRow[]; learned?: CpLearned[] } = {}) => suggestCardPayments({ rows, accounts, cardRows: o.cardRows ?? cardRows('2027-03-01'), learned: o.learned ?? [] });

test('normDesc: lowercase, digits dropped, punctuation runs to one space', () => {
  assert.equal(normDesc('  To ZEPHYR-CARD  #1234 / pmt '), 'to zephyr card pmt');
});

test('a payment whose card row is marked Personal names that row; a far or other-amount one does not count', () => {
  const learned = [{ description: 'Big Bank', cardAccountId: 2 }];
  const at = (o: Partial<CpCardRow>) => run([pay(10, '2027-02-10', 'Big Bank')], { learned, cardRows: cardRows('2027-01-01', [{ accountId: 2, postedDate: '2027-02-10', amountCents: 50000, open: false, personalTxnId: 77, ...o }]) }).get(10)?.suggestion;
  assert.deepEqual(at({}), { kind: 'card_payment', accountId: 2, before: false, personalTxnId: 77 });
  for (const o of [{ postedDate: '2027-03-20' }, { amountCents: 50001 }, { accountId: 3 }, { personalTxnId: undefined }]) assert.deepEqual(at(o), { kind: 'card_payment', accountId: 2, before: false }, JSON.stringify(o));
  assert.equal(at({ open: true, personalTxnId: undefined }), undefined); // an open row pairs as a transfer
});

test('learned card: two hand links of this exact text from this account: suggested, before the card history, and auto-accepted', () => {
  const hand = (id: number, description = 'ONLINE PMT 8841 ACME', o: Partial<CpLearned> = {}): CpLearned => ({ description, cardAccountId: 2, accountId: 1, byHand: true, id, ...o });
  const m = run([pay(10, '2027-02-10', 'ONLINE PMT 8841 ACME')], { learned: [hand(1), hand(2, 'online pmt 8841-acme')] });
  const p = m.get(10)!;
  assert.deepEqual(p.suggestion, { kind: 'card_payment', accountId: 2, before: true });
  assert.equal(p.learned, true);
  assert.equal(cardPaymentAuto(p), true);
  // not learned, a suggestion at most: other digits, once by hand, links a rule made, another bank account, or a link to another card too
  for (const learned of [[hand(1, 'ONLINE PMT 1234 ACME'), hand(2, 'ONLINE PMT 1234 ACME')], [hand(1)], [hand(1), hand(1)],
    [hand(1, undefined, { byHand: false }), hand(2, undefined, { byHand: false })], [hand(1, undefined, { accountId: 4 }), hand(2, undefined, { accountId: 4 })],
    [hand(1), hand(2), hand(3, undefined, { cardAccountId: 3, byHand: false })], [{ description: 'ONLINE PMT 8841 ACME', cardAccountId: 2 }, { description: 'ONLINE PMT 8841 ACME', cardAccountId: 2 }]]) {
    const q = run([pay(10, '2027-02-10', 'ONLINE PMT 8841 ACME')], { learned }).get(10);
    assert.equal(q?.learned ?? false, false, JSON.stringify(learned));
    assert.equal(q ? cardPaymentAuto(q) : false, false, JSON.stringify(learned));
  }
  // a text the owner linked by hand to two cards is no rule at all: neither card is offered, not even as a suggestion
  for (const other of [hand(3, undefined, { cardAccountId: 3 }), hand(3, undefined, { cardAccountId: 3, byHand: false })])
    assert.equal(run([pay(10, '2027-02-10', 'ONLINE PMT 8841 ACME')], { learned: [hand(1), hand(2), other] }).get(10), undefined, JSON.stringify(other));
});

test('rule 6: a learned text never pays a card the debit does not name: another card\'s last four, other digits, another bank account', () => {
  const accts: CpAccount[] = [...accounts.map(a => (a.id === 2 ? { ...a, last4: '4242' } : a.id === 3 ? { ...a, last4: '5555' } : a)), { id: 4, creditCardId: null, names: ['Savings'] }];
  const hand = (id: number, description: string, accountId = 1): CpLearned => ({ description, cardAccountId: 2, accountId, byHand: true, id });
  const learned = [hand(1, 'ONLINE PAYMENT TO CARD 4242'), hand(2, 'ONLINE PAYMENT TO CARD 4242')];
  const go = (description: string, o: { accountId?: number; learned?: CpLearned[]; cardLastFours?: Map<number, Set<string>>; accounts?: CpAccount[] } = {}) =>
    suggestCardPayments({ rows: [pay(10, '2027-02-10', description, -45600, o.accountId ?? 1)], accounts: o.accounts ?? accts, cardRows: cardRows('2027-03-01'), learned: o.learned ?? learned, cardLastFours: o.cardLastFours }).get(10);
  const p = go('ONLINE PAYMENT TO CARD 4242')!;
  assert.equal(p.learned, true);
  assert.equal(cardPaymentAuto(p), true);
  // the old bug: "TO CARD 5555" read as the 4242 text with its digits gone; now no card 2 at all, it names card 3
  assert.equal(go('ONLINE PAYMENT TO CARD 5555')?.suggestion.accountId === 2, false);
  assert.equal(go('ONLINE PAYMENT TO CARD 5555') ? cardPaymentAuto(go('ONLINE PAYMENT TO CARD 5555')!) : false, false);
  // a card's number known only from the card (cardLastFours), not an account's last4
  const plain = accounts.map(a => ({ ...a }));
  assert.equal(go('ONLINE PAYMENT TO CARD 5555', { accounts: plain, cardLastFours: new Map([[8, new Set(['5555'])]]) }), undefined);
  // a number no card has: the learned text was another, so a suggestion at most
  const q = go('ONLINE PAYMENT TO CARD 9090');
  assert.equal(q ? cardPaymentAuto(q) : false, false);
  // the same text from another bank account
  const r = go('ONLINE PAYMENT TO CARD 4242', { accountId: 4 });
  assert.equal(r ? cardPaymentAuto(r) : false, false);
  // learned on another account: "ONLINE PAYMENT" taught on account 4 says nothing about account 1
  const s = go('ONLINE PAYMENT', { learned: [hand(1, 'ONLINE PAYMENT', 4), hand(2, 'ONLINE PAYMENT', 4)] });
  assert.equal(s ? cardPaymentAuto(s) : false, false);
  const s2 = go('ONLINE PAYMENT', { learned: [hand(1, 'ONLINE PAYMENT'), hand(2, 'ONLINE PAYMENT')] })!;
  assert.equal(cardPaymentAuto(s2), true);
  // a learned text carrying another card's last four never pays this card
  assert.equal(go('ONLINE PAYMENT 5555', { learned: [hand(1, 'ONLINE PAYMENT 5555'), hand(2, 'ONLINE PAYMENT 5555')] }), undefined);
});

test('learned but not before the card history: suggestion only', () => {
  const p = run([pay(10, '2027-03-02', 'ONLINE PMT ACME')], { learned: [{ description: 'online pmt acme', cardAccountId: 2 }] }).get(10)!;
  assert.equal(p.suggestion.before, false);
  assert.equal(cardPaymentAuto(p), false);
  // exactly TRANSFER_DAYS before the first row is still inside the window
  assert.equal(run([pay(10, '2027-02-24', 'ONLINE PMT ACME')], { learned: [{ description: 'online pmt acme', cardAccountId: 2 }] }).get(10)!.suggestion.before, false);
});

test('round 10: a learned text dated inside the card history is never auto-accepted', () => {
  const hand = (id: number, o: Partial<CpLearned> = {}): CpLearned => ({ description: 'ONLINE PMTS', cardAccountId: 2, accountId: 1, byHand: true, id, ...o });
  const go = (date: string) => run([pay(10, date, 'ONLINE PMTS')], { learned: [hand(1), hand(2)] }).get(10)!;
  assert.equal(cardPaymentAuto(go('2027-02-10')), true);
  assert.equal(go('2027-03-02').learned, true);
  assert.equal(go('2027-03-02').suggestion.before, false);
  assert.equal(cardPaymentAuto(go('2027-03-02')), false);
  assert.equal(cardPaymentAuto(go('2027-02-24')), false);
});

test('round 10: a hand link of the text anywhere else (card payment, bank account, rule) stops the auto-accept', () => {
  const hand = (id: number, o: Partial<CpLearned> = {}): CpLearned => ({ description: 'ONLINE PMTS', cardAccountId: 2, accountId: 1, byHand: true, id, ...o });
  const accts: CpAccount[] = [...accounts, { id: 4, creditCardId: null, names: ['Savings'] }];
  const go = (learned: CpLearned[]) => suggestCardPayments({ rows: [pay(10, '2027-02-10', 'ONLINE PMTS')], accounts: accts, cardRows: cardRows('2027-03-01'), learned }).get(10);
  assert.equal(cardPaymentAuto(go([hand(1), hand(2)])!), true);
  for (const more of [
    hand(3, { cardAccountId: 3 }), hand(3, { cardAccountId: 4 }), hand(3, { cardAccountId: 3, byHand: false }), hand(3, { cardAccountId: 4, byHand: false }),
    hand(3, { cardAccountId: 3, kind: 'card_payment' }), hand(3, { cardAccountId: null, kind: 'personal' }), hand(3, { cardAccountId: null, kind: 'cost', byHand: false }),
    hand(3, { cardAccountId: 3, accountId: 4 }), hand(3, { cardAccountId: null, kind: 'personal', accountId: 4 }),
  ]) {
    const q = go([hand(1), hand(2), more]);
    assert.equal(q ? cardPaymentAuto(q) : false, false, JSON.stringify(more));
  }
  // a text hand-linked twice to a bank account and once to the card never auto-accepts
  const r = go([hand(1, { cardAccountId: 4 }), hand(2, { cardAccountId: 4 }), hand(3)]);
  assert.equal(r ? cardPaymentAuto(r) : false, false);
  // learned to a bank account: not a card payment at all
  assert.equal(go([hand(1, { cardAccountId: 4 }), hand(2, { cardAccountId: 4 })]), undefined);
  // card payment links teach like transfers to the card
  assert.equal(cardPaymentAuto(go([hand(1, { kind: 'card_payment' }), hand(2)])!), true);
  // a digit outside 0-9 is never learned: at most a suggestion
  const odd = suggestCardPayments({ rows: [pay(10, '2027-02-10', 'ONLINE PMTS ٥٥٥٥')], accounts, cardRows: cardRows('2027-03-01'), learned: [hand(1, { description: 'ONLINE PMTS ٥٥٥٥' }), hand(2, { description: 'ONLINE PMTS ٥٥٥٥' })] }).get(10);
  assert.equal(odd ? cardPaymentAuto(odd) : false, false);
  // format characters are dropped and fullwidth digits read as 0-9 (readable): the same text as the plain one, learned from it
  // and refused by it
  const at = (text: string, learned: CpLearned[]) => suggestCardPayments({ rows: [pay(10, '2027-02-10', text)], accounts: accts, cardRows: cardRows('2027-03-01'), learned }).get(10);
  assert.equal(cardPaymentAuto(at('ONLINE \u200bPMTS\u2060', [hand(1), hand(2)])!), true);
  const two = [hand(1, { description: 'ONLINE PMTS 4242' }), hand(2, { description: 'ONLINE PMTS 4242' })];
  assert.equal(cardPaymentAuto(at('ONLINE PMTS ４２４２', two)!), true);
  const wide = at('ONLINE PMTS 4242', [...two, hand(3, { description: 'ONLINE PMTS ４\u200b２４２', cardAccountId: 3, accountId: 4 })]);
  assert.equal(wide ? cardPaymentAuto(wide) : false, false);
});

test('learned to two different cards: not learned (falls back to the words)', () => {
  const learned = [{ description: 'pmt acme', cardAccountId: 2 }, { description: 'PMT ACME 9', cardAccountId: 3 }];
  assert.equal(run([pay(10, '2027-02-10', 'PMT ACME')], { learned }).size, 0);
});

test('fallback word match suggests but never auto-accepts', () => {
  const p = run([pay(10, '2027-02-10', 'To ZEPHYR CARD PMT 4455')]).get(10)!;
  assert.deepEqual(p.suggestion, { kind: 'card_payment', accountId: 2, before: true });
  assert.equal(p.learned, false);
  assert.equal(cardPaymentAuto(p), false);
});

test('fallback: generic words, short words and partial words do not match; two cards sharing a word are ambiguous', () => {
  assert.equal(run([pay(10, '2027-02-10', 'rewards visa card payment')]).size, 0);
  assert.equal(run([pay(10, '2027-02-10', 'ZEPHYRS PMT')]).size, 0);
  const both = suggestCardPayments({
    rows: [pay(10, '2027-02-10', 'Payment to Orbit card')], cardRows: cardRows('2027-03-01'), learned: [],
    accounts: [accounts[0], { id: 2, creditCardId: 7, names: ['Orbit Silver'] }, { id: 3, creditCardId: 8, names: ['Orbit Gold'] }],
  });
  assert.equal(both.size, 0);
  assert.equal(run([pay(10, '2027-02-10', 'zephyr and quartz')]).size, 0); // names two cards
});

test('an open credit of the same amount within the window on the card: a normal transfer, no card payment', () => {
  const near = cardRows('2027-03-01', [{ accountId: 2, postedDate: '2027-02-13', amountCents: 50000, open: true }]);
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD PMT')], { cardRows: near }).size, 0);
  const far = cardRows('2027-03-01', [{ accountId: 2, postedDate: '2027-02-20', amountCents: 50000, open: true }]);
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD PMT')], { cardRows: far }).size, 1);
  const linked = cardRows('2027-03-01', [{ accountId: 2, postedDate: '2027-02-13', amountCents: 50000, open: false }]);
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD PMT')], { cardRows: linked }).size, 1);
});

test('a pending credit of the same amount on the card blocks the suggestion (it is open: the posted row will pair)', () => {
  // the loader counts a pending, unlinked card row as open
  const pending = cardRows('2027-03-01', [{ accountId: 2, postedDate: '2027-02-12', amountCents: 50000, open: true }]);
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD PAYMENT')], { cardRows: pending }).size, 0);
  assert.equal(run([pay(10, '2027-02-10', 'ONLINE PMT ACME')], { cardRows: pending, learned: [{ description: 'online pmt acme', cardAccountId: 2 }] }).size, 0);
});

test('a late credit matching a debit already linked as a card payment is flagged as its card side', () => {
  const linked = [{ id: 10, cardAccountId: 2, postedDate: '2027-02-10', amountCents: 50000 }];
  const credit = (id: number, postedDate: string, amountCents = 50000, accountId = 2): CpRow => ({ id, accountId, postedDate, amountCents, description: 'PAYMENT THANK YOU' });
  assert.deepEqual([...cardSideOfPayments([credit(20, '2027-02-13')], linked)], [[20, 10]]);
  assert.equal(cardSideOfPayments([credit(20, '2027-02-20')], linked).size, 0); // outside the window
  assert.equal(cardSideOfPayments([credit(20, '2027-02-13', 40000)], linked).size, 0); // other amount
  assert.equal(cardSideOfPayments([credit(20, '2027-02-13', 50000, 3)], linked).size, 0); // other card
  assert.equal(cardSideOfPayments([credit(20, '2027-02-13', -50000)], linked).size, 0); // a debit
  // one debit is claimed once
  assert.deepEqual([...cardSideOfPayments([credit(20, '2027-02-12'), credit(21, '2027-02-13')], linked)], [[20, 10]]);
});

test('a card id must be a positive whole number', () => {
  assert.equal(cardAccountIdOf(12), 12);
  for (const bad of [undefined, null, 0, -3, 1.5, NaN, '5', {}, [2]]) assert.equal(cardAccountIdOf(bad), null);
});

test('name-word fallback needs a payment word: a store named like the card is not a payment', () => {
  assert.equal(run([pay(10, '2027-02-10', 'ZEPHYR STORE PURCHASE 4455')]).size, 0);
  assert.equal(run([pay(10, '2027-02-10', 'ZEPHYR #123 SEATTLE WA')]).size, 0);
  assert.equal(run([pay(10, '2027-02-10', 'ZEPHYR CARD PAYMENT 4455')]).get(10)?.suggestion.accountId, 2);
  assert.equal(run([pay(10, '2027-02-10', 'ZEPHYR AUTOPAY')]).get(10)?.suggestion.accountId, 2);
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD')]).size, 0); // no payment word
});

test('credits and rows on a card account are never card payments', () => {
  assert.equal(run([pay(10, '2027-02-10', 'To ZEPHYR CARD', 50000), pay(11, '2027-02-10', 'To ZEPHYR CARD', -50000, 3)]).size, 0);
});

test('hand action refusals: linked, credit, card account row, target not a card', () => {
  const ok = { amountCents: -500, matchStatus: 'unmatched', account: { creditCardId: null } };
  const card = { creditCardId: 7 };
  assert.equal(cardPaymentRefusal(ok, card), null);
  assert.equal(cardPaymentRefusal({ ...ok, matchStatus: 'suggested' }, card), null);
  assert.equal(cardPaymentRefusal({ ...ok, matchStatus: 'matched' }, card)?.status, 409);
  assert.equal(cardPaymentRefusal({ ...ok, amountCents: 500 }, card)?.status, 400);
  assert.equal(cardPaymentRefusal({ ...ok, account: { creditCardId: 3 } }, card)?.status, 400);
  assert.equal(cardPaymentRefusal(ok, { creditCardId: null })?.status, 400);
  assert.equal(cardPaymentRefusal(ok, null)?.status, 400);
});

test('accept options and the card: picker', () => {
  assert.deepEqual(acceptOptions({ kind: 'card_payment', accountId: 2, before: true }, c => String(c)).map(o => [o.label, o.body]), [['Accept', { action: 'accept' }]]);
  assert.deepEqual(linkBody('card:12'), { action: 'card_payment', cardAccountId: 12 });
});

// ---- postings ----
const GO = '2027-01-01';
const accts: BankAcctForBooks[] = [
  { id: 1, creditCardId: null, ledgerAccountId: 50 }, // mapped checking
  { id: 4, creditCardId: null, ledgerAccountId: null }, // unmapped personal
  { id: 2, creditCardId: 7, ledgerAccountId: null }, // card
  { id: 3, creditCardId: 8, ledgerAccountId: null },
];
const row = (id: number, accountId: number, postedDate: string, amountCents: number, pending = false) => ({ id, accountId, postedDate, amountCents, pending, description: `row ${id}` });
const post = (rows: ReturnType<typeof row>[], refId = 2) => desiredBankEntries({ rows, links: rows.map(r => ({ txnId: r.id, kind: 'card_payment', refId, amountCents: Math.abs(r.amountCents) })), accounts: accts, orderDays: new Map(), goLive: GO });

test('card payment from a mapped account posts Dr card, Cr the account, like a transfer', () => {
  const d = post([row(10, 1, '2027-02-04', -30000)]);
  assert.equal(d.length, 1);
  assert.equal(d[0].sourceKey, 'bank:10');
  assert.equal(d[0].date, '2027-02-04');
  assert.deepEqual(d[0].lines.map(l => [l.account, l.amountCents]), [['card:7', 30000], [50, -30000]]);
});

test('card payment from an unmapped (personal) account: Dr card, Cr card-payment transfers (neither a draw nor a contribution)', () => {
  const d = post([row(10, 4, '2027-02-04', -30000)], 3);
  assert.deepEqual(d[0].lines.map(l => [l.account, l.amountCents]), [['card:8', 30000], ['card_payment_transfers', -30000]]);
});

test('card payment: pending, before go-live, a credit, a card-account row, or a non-card target post nothing', () => {
  assert.equal(post([row(10, 1, '2027-02-04', -30000, true)]).length, 0);
  assert.equal(post([row(10, 1, '2026-12-30', -30000)]).length, 0);
  assert.equal(post([row(10, 1, '2027-02-04', 30000)]).length, 0);
  assert.equal(post([row(10, 2, '2027-02-04', -30000)], 3).length, 0);
  assert.equal(post([row(10, 1, '2027-02-04', -30000)], 4).length, 0);
});

test('two accounts mapped to the same card: the late credit on the second account is flagged', () => {
  const accts = [{ id: 2, creditCardId: 7 }, { id: 9, creditCardId: 7 }, { id: 3, creditCardId: 8 }];
  const linked = [{ id: 10, cardAccountId: 2, postedDate: '2027-02-10', amountCents: 50000 }];
  const credit = { id: 20, accountId: 9, postedDate: '2027-02-12', amountCents: 50000, description: 'PAYMENT THANK YOU' };
  assert.equal(cardSideOfPayments([credit], linked).size, 0); // no mapping given: by account id
  assert.deepEqual([...cardSideOfPayments([credit], linked, accts)], [[20, 10]]);
  assert.equal(cardSideOfPayments([{ ...credit, accountId: 3 }], linked, accts).size, 0); // another card
});

test('two accounts mapped to the same card: an open credit on either blocks the suggestion, history is per card', () => {
  const accts: CpAccount[] = [...accounts, { id: 9, creditCardId: 7, names: ['Account 3333'] }];
  const open: CpCardRow = { accountId: 9, postedDate: '2027-02-11', amountCents: 50000, open: true };
  const learned = [{ description: 'online pmt acme', cardAccountId: 2 }];
  const m = suggestCardPayments({ rows: [pay(10, '2027-02-10', 'ONLINE PMT ACME')], accounts: accts, cardRows: cardRows('2027-03-01', [open]), learned });
  assert.equal(m.size, 0);
  // the other account's older row means the payment is not before the card's history
  const older: CpCardRow = { accountId: 9, postedDate: '2027-02-09', amountCents: -100, open: false };
  const p = suggestCardPayments({ rows: [pay(10, '2027-02-10', 'ONLINE PMT ACME')], accounts: accts, cardRows: cardRows('2027-03-01', [older]), learned }).get(10)!;
  assert.equal(p.suggestion.before, false);
});

test('wallet debits (AMAZON PAY, APPLE PAY) are not card payments; real payment words still are', () => {
  const accts: CpAccount[] = [{ id: 1, creditCardId: null, names: ['Checking'] }, { id: 2, creditCardId: 7, names: ['Amazon Prime Visa'] }, { id: 3, creditCardId: 8, names: ['Apple Card'] }];
  const go = (d: string) => suggestCardPayments({ rows: [pay(10, '2027-02-10', d)], accounts: accts, cardRows: [{ accountId: 2, postedDate: '2027-03-01', amountCents: -1, open: false }], learned: [] });
  assert.equal(go('AMAZON PAY').size, 0);
  assert.equal(go('APPLE PAY').size, 0);
  assert.equal(go('AMAZON ACH').size, 0);
  assert.equal(go('AMAZON VISA PAYMENT').get(10)?.suggestion.accountId, 2);
  assert.equal(go('AMAZON EPAY').get(10)?.suggestion.accountId, 2);
});

test('a leading ACH naming one card, and EPAYMENT, are card payments; shops and wallets are not', () => {
  const one: CpAccount[] = [{ id: 1, creditCardId: null, names: ['Checking'] }, { id: 2, creditCardId: 7, names: ['Bilt Card'] }, { id: 3, creditCardId: 8, names: ['Amex Gold'] }];
  const two: CpAccount[] = [...one, { id: 4, creditCardId: 9, names: ['Amex Blue'] }];
  const go = (d: string, accts = one) => suggestCardPayments({ rows: [pay(10, '2027-02-10', d)], accounts: accts, cardRows: [{ accountId: 2, postedDate: '2027-03-01', amountCents: -1, open: false }], learned: [] });
  assert.equal(go('ACH: BILT CARD').get(10)?.suggestion.accountId, 2);
  assert.equal(go('ACH: AMEX EPAYMENT').get(10)?.suggestion.accountId, 3);
  assert.equal(go('ACH: AMEX EPAYMENT', two).size, 0);
  assert.equal(go('BILT CARD SHOP 123').size, 0);
  assert.equal(go('AMAZON PAY').size, 0);
});

test('Personal credit: on a card it is a transfer from a personal account; on a bank account it is a contribution', () => {
  const personal = (r: ReturnType<typeof row>) => desiredBankEntries({ rows: [r], links: [{ txnId: r.id, kind: 'personal', refId: 0, amountCents: Math.abs(r.amountCents) }], accounts: accts, orderDays: new Map(), goLive: GO });
  assert.deepEqual(personal({ ...row(20, 2, '2027-02-04', 90000), description: 'ONLINE PAYMENT THANK YOU' })[0].lines.map(l => [l.account, l.amountCents]), [['card:7', 90000], ['card_payment_transfers', -90000]]);
  assert.deepEqual(personal(row(21, 1, '2027-02-04', 90000))[0].lines.map(l => [l.account, l.amountCents]), [[50, 90000], ['owner_contributions', -90000]]);
  assert.deepEqual(personal(row(22, 2, '2027-02-04', -1500))[0].lines.map(l => [l.account, l.amountCents]), [['owner_draws', 1500], ['card:7', -1500]]);
});

test('Personal credit on a card: a store refund goes back to owner draws, a payment text to card-payment transfers', () => {
  const personal = (description: string) => desiredBankEntries({ rows: [{ ...row(30, 2, '2027-02-04', 4500), description }], links: [{ txnId: 30, kind: 'personal', refId: 0, amountCents: 4500 }], accounts: accts, orderDays: new Map(), goLive: GO })[0].lines.map(l => [l.account, l.amountCents]);
  assert.deepEqual(personal('ACME STORE REFUND 1234'), [['card:7', 4500], ['owner_draws', -4500]]);
  assert.deepEqual(personal('AUTOPAY 0302'), [['card:7', 4500], ['card_payment_transfers', -4500]]);
});

test('saysCardCreditPayment: issuer texts and payment words yes, refunds no', () => {
  for (const s of ['PAYMENT - THANK YOU', 'EPAYMENT 0302', 'AUTOPAY PAYMENT THANK YOU 0302', 'ACH PMT 99', 'Online transfer from checking', 'THANK YOU', 'ONETIMEPAYMENT', 'PYMT RECEIVED']) assert.equal(saysCardCreditPayment(s), true, s);
  for (const s of ['ACME STORE REFUND', 'WIDGET SHOP RETURN 4411', 'STATEMENT CREDIT', '1234']) assert.equal(saysCardCreditPayment(s), false, s);
});
