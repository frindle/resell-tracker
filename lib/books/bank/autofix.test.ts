// Pure tests for the auto-fixes in autofix.ts and the match.ts pieces they use. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedSwap, nearNumberPick, rewardsAutoPick, transferAutoPicks, cardPaymentPicks, saysPayment, notCardPayment, cardCreditForm, creditNumbersOk, ISSUER_PAYMENT_FORMS, precedentPlan, normDesc, type SwapInput, type PrecedentRow, type PastTransfer } from './autofix.ts';
import { uniqueTransferPairs, suggestTransfers, ruleMatches, type MatchTxn, type MatchOrder, type MatchAccount, type MatchRuleIn, type Suggestion } from '../match.ts';

let nid = 500;
const tx = (o: Partial<MatchTxn> & { amountCents: number; postedDate: string }): MatchTxn => ({ id: nid++, accountId: 1, description: 'ACME STORE', matchStatus: 'unmatched', ...o });
const ord = (o: Partial<MatchOrder> & { id: number }): MatchOrder => ({
  platform: 'Acme', orderNumber: null, orderDate: '2027-02-01', cardId: 7, cost: 100, shippingCost: 0, insuranceCost: 0, taxAmount: 0, subtotalAmount: 100, cancelled: false, ...o,
});
const accounts: MatchAccount[] = [{ id: 1, last4: '1111', creditCardId: 7 }, { id: 2, last4: '2222', creditCardId: null }, { id: 3, last4: '3333', creditCardId: null }];

// ---- named-order swap ----
const A = ord({ id: 1, orderNumber: '2000111122223333', linkedCents: 10000 });
const B = ord({ id: 2, orderNumber: '2000999988887777' });
function swapInput(over: Partial<SwapInput> = {}, xDesc = 'ACME MASKED 0042'): SwapInput {
  const t = tx({ id: 10, amountCents: -10000, postedDate: '2027-02-04', description: 'ACME 2000111122223333' });
  const x = { ...tx({ id: 11, amountCents: -10000, postedDate: '2027-02-03', description: xDesc, matchStatus: 'matched' }), pending: false, creditCardId: 7 };
  return {
    t, sg: { kind: 'named_order', orderId: 1, number: '2000111122223333', fitOrderId: 2, linked: true },
    holders: [{ row: x, links: [{ kind: 'order_charge', refId: 1, amountCents: 10000, matchedBy: 'auto:amount' }] }], orders: [A, B], noRule: new Set(), ...over,
  };
}
test('named swap: X moves to B, T to A', () => {
  assert.deepEqual(namedSwap(swapInput()), { xId: 11, tId: 10, aId: 1, bId: 2 });
});
test('named swap: refused when X names an order, B is ambiguous, B is on another card, X has several links', () => {
  assert.equal(namedSwap(swapInput({}, 'ACME 2000999988887777')), null);
  assert.equal(namedSwap(swapInput({ orders: [A, B, ord({ id: 3, orderNumber: '2000555566667777' })] })), null);
  assert.equal(namedSwap(swapInput({ orders: [A, ord({ ...B, cardId: 8 })] })), null);
  const i = swapInput();
  i.holders[0].links.push({ kind: 'personal', refId: 0, amountCents: 5 });
  assert.equal(namedSwap(i), null);
});
test('named swap: refused for a pending X, a user-undone row, a different amount, or B outside the window', () => {
  const p = swapInput(); p.holders[0].row.pending = true;
  assert.equal(namedSwap(p), null);
  assert.equal(namedSwap(swapInput({ noRule: new Set([10]) })), null);
  const d = swapInput(); d.t.amountCents = -9000;
  assert.equal(namedSwap(d), null);
  assert.equal(namedSwap(swapInput({ orders: [A, ord({ ...B, orderDate: '2027-01-01' })] })), null);
});

test('named swap: a link a person or a rule made is never moved', () => {
  for (const by of ['user', 'rule:3', undefined]) {
    const i = swapInput();
    i.holders[0].links[0].matchedBy = by;
    assert.equal(namedSwap(i), null);
  }
});

// ---- near order number ----
const NB = ord({ id: 2, orderNumber: '2000111122223333' });
const nearT = (over: Partial<MatchTxn> = {}) => tx({ id: 20, amountCents: -10000, postedDate: '2027-02-03', description: 'ACME 2000111122223399', ...over });
const nearSg = (number = '2000111122223399'): Extract<Suggestion, { kind: 'named_order' }> => ({ kind: 'named_order', orderId: null, number, fitOrderId: 2 });
const near = (t: MatchTxn, sg: Extract<Suggestion, { kind: 'named_order' }>, orders: MatchOrder[], more: MatchTxn[] = [], sug = new Map<number, Suggestion>()) =>
  nearNumberPick({ t, sg, orders, accounts, noRule: new Set(), txns: [t, ...more], sug });
test('near number: links when the last two digits differ', () => {
  assert.equal(near(nearT(), nearSg(), [NB]), 2);
});
test('near number: refuses a 12-digit prefix share, another card, a rival row, or a second order that fits', () => {
  assert.equal(near(nearT({ description: 'ACME 2000111122220000' }), nearSg('2000111122220000'), [NB]), null);
  assert.equal(near(nearT({ accountId: 2 }), nearSg(), [NB]), null);
  assert.equal(near(nearT(), nearSg(), [NB], [tx({ amountCents: -10000, postedDate: '2027-02-04', description: 'ACME' })]), null);
  assert.equal(near(nearT(), nearSg(), [NB], [tx({ id: 30, amountCents: -50, postedDate: '2027-02-04' })], new Map([[30, { kind: 'order', orderIds: [2] } as Suggestion]])), null);
});

// ---- rewards ----
const cb = (n: number): Suggestion => ({ kind: 'cashback', portal: false, options: Array.from({ length: n }, (_, i) => ({ units: [{ orderId: i + 1, cb: 1, ax: 0, portal: 0, cents: 1 }], aggregate: false })) });
test('rewards: one option on a redemption auto-picks; two options or another description do not', () => {
  assert.ok(rewardsAutoPick(cb(1), 'MANUAL REWARDS REDEMPTION'));
  assert.equal(rewardsAutoPick(cb(2), 'MANUAL REWARDS REDEMPTION'), null);
  assert.equal(rewardsAutoPick(cb(1), 'ACME CREDIT'), null);
});

// ---- user rules ----
test('rule: a pattern with a space matches the descriptor without one, and the other way', () => {
  const r: MatchRuleIn = { id: 1, bankAccountId: null, pattern: 'Eigen Labs', isRegex: false, sign: 'any', minCents: null, maxCents: null, action: 'personal', enabled: true };
  assert.equal(ruleMatches(r, { accountId: 1, amountCents: -100, description: 'EIGENLABS PAYMENT' }), true);
  assert.equal(ruleMatches({ ...r, pattern: 'EigenLabs' }, { accountId: 1, amountCents: -100, description: 'Eigen  Labs inc' }), true);
  assert.equal(ruleMatches(r, { accountId: 1, amountCents: -100, description: 'OTHER' }), false);
});

// ---- transfers ----
test('transfers: unique pair is reported; two candidates are not', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01' }), c = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02' });
  assert.deepEqual(uniqueTransferPairs([d, c], accounts).map(p => [p.aId, p.bId]), [[1, 2]]);
  const c2 = tx({ id: 3, accountId: 3, amountCents: 5000, postedDate: '2027-02-03' });
  assert.equal(suggestTransfers([d, c, c2], accounts).length, 1);
  assert.deepEqual(uniqueTransferPairs([d, c, c2], accounts), []);
});
test('transfers: auto when a description names the other account or the user did the same before; otherwise only suggested', () => {
  const mk = (dd: string, cd: string) => {
    const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01', description: dd }), c = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02', description: cd });
    return { txns: [d, c], pairs: uniqueTransferPairs([d, c], accounts) };
  };
  let m = mk('TRANSFER TO 3333', 'DEPOSIT');
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [], new Set()).length, 1);
  m = mk('ONLINE XFER 91', 'DEPOSIT 7');
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [], new Set()).length, 0);
  const past = [{ debitAccountId: 2, creditAccountId: 3, debitDesc: 'ONLINE XFER 12', creditDesc: 'other' }];
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, past, new Set()).length, 1);
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, [{ ...past[0], debitAccountId: 3 }], new Set()).length, 0);
  assert.equal(transferAutoPicks(m.pairs, m.txns, accounts, past, new Set([1])).length, 0);
});

// ---- card payments ----
// bank 2 and 3; cards: 4 Discover (an issuer's name), 5 Orbit Nova Store, 6 and 7 two cards of one issuer (Nimbus), 8 a second account on card 6.
const cpAccounts: MatchAccount[] = [
  { id: 2, last4: '2222', creditCardId: null }, { id: 3, last4: '3333', creditCardId: null },
  { id: 4, last4: '4444', creditCardId: 14 }, { id: 5, last4: '5555', creditCardId: 15 },
  { id: 6, last4: '6666', creditCardId: 16 }, { id: 7, last4: '7777', creditCardId: 17 }, { id: 8, last4: null, creditCardId: 16 },
];
const cpNames = new Map<number, string[]>([[4, ['Discover (4444)', 'Discover Rewards']], [5, ['Orbit Nova Store Card', '']], [6, ['Nimbus Gold', '']], [7, ['Nimbus Platinum', '']], [8, ['Nimbus Gold', '']]]);
const cpPick = (txns: MatchTxn[], history: PastTransfer[] = [], noRule = new Set<number>(), cardNames = new Map<number, string>()) =>
  cardPaymentPicks(txns, cpAccounts, history, noRule, cpNames, cardNames).map(p => [p.aId, p.bId]);
/** A debit (id 1, bank `dAcct`, Mar 2) and a card credit (id 2, account `cAcct`, Mar 3) of one amount. */
const cpPair = (d: string, c: string, o: { amt?: number; dAcct?: number; cAcct?: number } = {}) => [
  tx({ id: 1, accountId: o.dAcct ?? 2, amountCents: -(o.amt ?? 30000), postedDate: '2027-03-02', description: d }),
  tx({ id: 2, accountId: o.cAcct ?? 4, amountCents: o.amt ?? 30000, postedDate: '2027-03-03', description: c }),
];
let handId = 9000;
/** `n` earlier links of debit text `debitDesc` from bank `from` to a credit on `to`, each a distinct debit, by hand unless `byHand` is false. */
const taught = (debitDesc: string, to = 4, n = 2, o: { from?: number; creditDesc?: string; byHand?: boolean } = {}): PastTransfer[] =>
  Array.from({ length: n }, () => ({ debitAccountId: o.from ?? 2, creditAccountId: to, debitDesc, creditDesc: o.creditDesc ?? 'PAYMENT THANK YOU', byHand: o.byHand ?? true, debitId: handId++ }));

test('card payments: saysPayment reads pay words, not wallets (a hint for suggestions only)', () => {
  assert.equal(saysPayment('MOBILE PAYMENT - THANK YOU'), true);
  assert.equal(saysPayment('ONETIMEPAYMENT'), true);
  assert.equal(saysPayment('ACH NIMBUS EPAYMENT 0042'), true);
  assert.equal(saysPayment('AUTOPAY 1234'), true);
  assert.equal(saysPayment('AMAZON PAY'), false);
  assert.equal(saysPayment('ACH ORBIT CORP'), false);
  for (const text of ['LATE PAYMENT FEE REVERSAL', 'PAYMENT REVERSAL', 'RETURNED PAYMENT FEE', 'PAYMENT REFUND', 'INTEREST CHARGE PAYMENT',
    'CREDIT ADJ PAYMENT', 'PAYMENT ADJUSTMENT', 'CASHBACK PAYMENT', 'CASH BACK PAYMENT', 'AMAZON PAYMENTS', 'PAYPAL PAYMENT', 'MERCHANT PAYMENT RECEIVED',
    'RETURNED PAYMENT', 'NSF PAYMENT', 'BALANCE TRANSFER PAYMENT', 'OVERPAYMENT CREDIT', 'PAYMENT RETURN', 'PAYMENT REVERSED NSF', 'CHARGEBACK PAYMENT',
    'CASH ADVANCE PAYMENT', 'REWARDS PAYMENT', 'VENMO PAYMENT', 'AMZN MKTP PAYMENT', 'PROVISIONAL CREDIT DISPUTE PAYMENT'])
    assert.equal(saysPayment(text), false, text);
});

test('card payments: rule 1 and 2 pieces: an exact issuer form, and no number but the debit account\'s own', () => {
  assert.equal(cardCreditForm('PAYMENT - THANK YOU'), 'payment thank you');
  assert.equal(cardCreditForm('AUTOPAY PAYMENT, THANK YOU 0302'), 'autopay payment thank you');
  assert.equal(cardCreditForm('Payment Received  Thank-You'), 'payment received thank you');
  assert.equal(cardCreditForm('12-34 #'), null);
  for (const f of ['PAYMENT THANK YOU', 'AUTOPAY PAYMENT THANK YOU', 'ONLINE PAYMENT THANK YOU', 'MOBILE PAYMENT - THANK YOU', 'PAYMENT RECEIVED, THANK YOU'])
    assert.equal(ISSUER_PAYMENT_FORMS.has(cardCreditForm(f)!), true, f);
  for (const f of ['PAYMENT', 'THANK YOU', 'PAYMENT THANK YOU REVERSAL', 'RETURNED PAYMENT THANK YOU', 'BAL TRANSFER PAYMENT', 'PAYMENT RTN', 'ONLINE PAYMENT', 'PAYMENTTHANKYOU'])
    assert.equal(ISSUER_PAYMENT_FORMS.has(cardCreditForm(f)!), false, f);
  for (const [text, ok] of [['PAYMENT THANK YOU', true], ['PAYMENT FROM CHK 2222', true], ['PAYMENT FROM CHK ...222', true], ['PAYMENT FROM CHK 22', true],
    ['PAYMENT FROM CHK 22-22', true], ['PAYMENT 03/02', true], ['PAYMENT 03/02/27', true],
    ['PAYMENT FROM ACCT 98-76', false], ['PAYMENT FROM ACCT 98 76', false], ['PAYMENT FROM ACCT 98.76', false], ['PAYMENT FROM CHK 987', false],
    ['PAYMENT FROM CHK ９８７６', false], ['PAYMENT FROM CHK 3333', false], ['PAYMENT FROM CHK 12222', false], ['PAYMENT FROM CHK 2222 AND 9876', false],
    ['PAYMENT 2027-03-02', false], ['PAYMENT FROM CHK ...876', false]] as [string, boolean][])
    assert.equal(creditNumbersOk(text, '2222'), ok, text);
  assert.equal(creditNumbersOk('PAYMENT FROM CHK 2222', null), false);
  assert.equal(creditNumbersOk('PAYMENT THANK YOU', null), true);
});

test('card payments: certain path: the debit names the card by its last four and the credit is an exact issuer form', () => {
  for (const d of ['CARD PMT 4444', 'TRANSFER TO CARD 4444', 'ONLINE PAYMENT TO CRD XXXX4444', 'PAYMENT TO CARD ...4444', 'ONLINE PMT (4444)',
    'CARD PMT 4444 CONF 88123456', 'DISCOVER E-PAYMENT 4444', 'ONLINE PMT TO CARD ENDING 4444', 'ONE TIME PAYMENT 4444', 'E PAYMENT TO YOUR CARD 4444',
    'ONLINE PAYMENT TO THE CARD 4444', 'PAYMENT FOR ACCT XXXX4444', 'ONLINE PMT FROM CHK 2222 TO CRD 4444'])
    for (const c of ['PAYMENT THANK YOU', 'AUTOPAY PAYMENT THANK YOU', 'MOBILE PAYMENT - THANK YOU', 'PAYMENT RECEIVED, THANK YOU', 'ONLINE PAYMENT THANK YOU 2222'])
      assert.deepEqual(cpPick(cpPair(d, c)), [[1, 2]], `${d} / ${c}`);
  // the card's other number is the card
  assert.deepEqual(cardPaymentPicks(cpPair('CARD PMT 4321', 'PAYMENT THANK YOU'), cpAccounts, [], new Set(), cpNames, new Map(), { cardLastFours: new Map([[14, new Set(['4444', '4321'])]]) }).length, 1);
  // a card name alone, an issuer word alone, a payee-less debit: suggestions, whatever the credit says
  for (const d of ['DISCOVER EPAYMENT', 'DISCOVER ONLINE PMT', 'NIMBUS GOLD EPAYMENT', 'NIMBUS PLATINUM ONLINE PMT', 'ORBIT NOVA ONLINE PMT', 'NIMBUS ONLINE PMT',
    'ONLINE PAYMENT', 'ONLINE PMT', 'E-PAYMENT', 'CREDIT CARD AUTOPAY', 'WEB PMT', 'ONLINE TRANSFER', 'MOBILE PMT THANK YOU', 'ONETIMEPAYMENT', 'TO CARD 4444',
    'DISCOVER E-PAYMENT TO CARD', 'PAYMENT TO DISCOVER', 'FREEDOM MOBILE PAYMENT', 'CHASE FREEDOM PAYMENT', 'SAPPHIRE PREFERRED ONLINE PAYMENT'])
    for (const [c, cAcct] of [['PAYMENT THANK YOU', 4], ['PAYMENT FROM CHK 2222', 4], ['PAYMENT THANK YOU', 5], ['PAYMENT THANK YOU', 6], ['PAYMENT THANK YOU', 7]] as [string, number][])
      assert.deepEqual(cpPick(cpPair(d, c, { cAcct })), [], `${d} / ${c} on ${cAcct}`);
  // the card's word with the card's name spelled out still needs the last four
  const nm = new Map(cpNames); nm.set(4, ['Freedom', 'Chase Freedom']);
  assert.deepEqual(cardPaymentPicks(cpPair('CHASE FREEDOM MOBILE PAYMENT', 'PAYMENT THANK YOU'), cpAccounts, [], new Set(), nm).length, 0);
  assert.deepEqual(cardPaymentPicks(cpPair('CHASE FREEDOM MOBILE PAYMENT 4444', 'PAYMENT THANK YOU'), cpAccounts, [], new Set(), nm).length, 1);
  // a credit on a bank account is not a card payment here (transferAutoPicks handles it), nor a debit on a card
  assert.deepEqual(cpPick(cpPair('CARD PMT 4444', 'PAYMENT THANK YOU', { cAcct: 3 })), []);
  assert.deepEqual(cpPick(cpPair('CARD PMT 4444', 'PAYMENT THANK YOU', { dAcct: 5 })), []);
  // the transfer step, where the pair is unique, leaves every payment to a card to this one
  const t = cpPair('CARD PMT 4444', 'PAYMENT THANK YOU');
  assert.equal(transferAutoPicks(uniqueTransferPairs(t, cpAccounts), t, cpAccounts, taught('CARD PMT 4444'), new Set()).length, 0);
});

test('card payments: round 7 and 8 card credits never link, whatever the debit', () => {
  const R7 = ['RETURNED PAYMENT', 'OVER-PAYMENT CREDIT', 'OVER PAYMENT CREDIT', 'CHARGE-BACK PAYMENT', 'CHARGE BACK PAYMENT', 'BAL TRANSFER PAYMENT',
    'BALANCE XFER PAYMENT', 'BAL XFER PAYMENT', 'CASH ADV PAYMENT', 'PYPL PAYMENT', 'PAYPAL PAYMENT', 'AMAZON PAYMENTS', 'AMAZON.COM PAYMENT', 'PAYMENT RTN',
    'RET PAYMENT', 'RTN PAYMENT', 'PAYMENT WITH POINTS', 'POINTS PAYMENT', 'REJECTED PAYMENT', 'DECLINED PAYMENT', 'FAILED PAYMENT', 'NSF PAYMENT',
    'NSF RETURN PAYMENT', 'NON-SUFFICIENT FUNDS PAYMENT', 'APPLE CASH PAYMENT', 'PAYPALPAYMENT', 'RETURNEDPAYMENT', 'MERCHANT PAYMENT', 'MERCH PAYMENT',
    'MERCHANT PMT', 'DISPUTE PAYMENT', 'DISPUTED PAYMENT', 'DISPUTE CREDIT PAYMENT', 'CASHBACK PAYMENT', 'CASH BACK PAYMENT', 'REWARD PAYMENT',
    'REWARDS PAYMENT', 'BALANCE TRANSFER PAYMENT', 'CASH ADVANCE PAYMENT', 'VENMO PAYMENT', 'ZELLE PAYMENT', 'OVERPAYMENT', 'CHARGEBACK PAYMENT',
    'PAYMENT REVERSAL', 'PAYMENT RETURNED NSF', 'RETURN PAYMENT', 'PMT RETURNED', 'PAYMENT RETURN ITEM', 'LATE PAYMENT FEE REVERSAL', 'PAYMENT REFUND',
    'INTEREST CHARGE PAYMENT CREDIT', 'CREDIT ADJ PAYMENT', 'PAYMENT', 'ONETIMEPAYMENT', 'ONLINE PAYMENT CONF', 'DIRECTPAY FULL BALANCE', 'ORBIT RETAIL REFUND',
    'CORNER SHOP RETURN', 'ONLINE TRANSFER RECEIVED', 'PAYMENT THANK YOU REVERSAL'];
  const learned = taught('ACH BIGCO EPAY');
  for (const d of ['CARD PMT 4444', 'ACH BIGCO EPAY']) {
    assert.deepEqual(cpPick(cpPair(d, 'PAYMENT THANK YOU'), learned), [[1, 2]], `${d}: control`);
    for (const c of R7) assert.deepEqual(cpPick(cpPair(d, c), learned), [], `${d} / ${c}`);
  }
});

test('card payments: a card credit carrying any number but the debit account\'s own never links (round 8: 98-76, 987)', () => {
  // the owner once linked "PAYMENT FROM CHK 2222" on card 4 by hand: that text is card 4's own form now, its numbers still count
  const learned = [...taught('ACH BIGCO EPAY'), ...taught('OLD PMT', 4, 1, { creditDesc: 'PAYMENT FROM CHK 2222' })];
  for (const d of ['DISCOVER EPAYMENT', 'CARD PMT 4444', 'ACH BIGCO EPAY', 'ONLINE PAYMENT'])
    for (const c of ['PAYMENT FROM CHK 9876', 'PAYMENT FROM CHK XXXX9876', 'PAYMENT FROM CHK 987', 'PAYMENT FROM CHK ...876', 'PAYMENT FROM ACCT 98-76',
      'PAYMENT FROM CHK 98-76', 'PAYMENT FROM CHK 98 76', 'PAYMENT FROM CHK 98.76', 'PAYMENT FROM SAVINGS', 'PAYMENT FROM CHK 3333', 'PAYMENT FROM CHK ９８７６',
      'PAYMENT FROM CHK 2222 AND 9876', 'PAYMENT FROM ACCOUNT ENDING IN 9876', 'ONLINE PAYMENT FROM XXXX9876', 'PAYMENT REF 12349876', 'PAYMENT THANK YOU 9876',
      'PAYMENT THANK YOU 987', 'PAYMENT THANK YOU 0303', 'PAYMENT THANK YOU 3333', 'ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 9876'])
      assert.deepEqual(cpPick(cpPair(d, c), learned), [], `${d} / ${c}`);
  // the debit account's own number (or its end), on an issuer form or on the card's own learned form, is fine
  for (const d of ['CARD PMT 4444', 'ACH BIGCO EPAY'])
    for (const c of ['PAYMENT THANK YOU', 'PAYMENT THANK YOU 2222', 'PAYMENT THANK YOU ...222', 'PAYMENT FROM CHK 2222', 'PAYMENT FROM CHK 222', 'PAYMENT FROM CHK 22-22'])
      assert.deepEqual(cpPick(cpPair(d, c), learned), [[1, 2]], `${d} / ${c}`);
  // a learned form is that card's only: card 5 never saw it
  assert.deepEqual(cpPick(cpPair('CARD PMT 5555', 'PAYMENT FROM CHK 2222', { cAcct: 5 }), learned), []);
  assert.deepEqual(cpPick(cpPair('CARD PMT 5555', 'PAYMENT THANK YOU', { cAcct: 5 }), learned), [[1, 2]]);
  // a form learned from a rule's link, not the owner's, teaches nothing
  assert.deepEqual(cpPick(cpPair('CARD PMT 4444', 'PAYMENT FROM CHK 2222'), taught('OLD PMT', 4, 2, { creditDesc: 'PAYMENT FROM CHK 2222', byHand: false })), []);
  // a number the debit's account shares with another account, or with a card, is no one's
  for (const shared of [[...cpAccounts, { id: 9, last4: '2222', creditCardId: null }], [...cpAccounts.filter(a => a.id !== 5), { id: 5, last4: '2222', creditCardId: 15 }]] as MatchAccount[][])
    assert.equal(cardPaymentPicks(cpPair('CARD PMT 4444', 'PAYMENT THANK YOU 2222'), shared, [], new Set(), cpNames).length, 0);
});

test('card payments: learned path: the exact text from the same bank account, linked by hand twice to one card', () => {
  const d = (text: string, o: Partial<MatchTxn> = {}) => tx({ id: 1, accountId: 2, amountCents: -9000, postedDate: '2027-03-02', description: text, ...o });
  const c = tx({ id: 2, accountId: 6, amountCents: 9000, postedDate: '2027-03-03', description: 'ONLINE PAYMENT CONF' });
  // linked by hand to account 8 (card 16 too) with the card's own credit text
  const past = taught('ACH BIG BANK 1', 8, 2, { creditDesc: 'ONLINE PAYMENT CONF' });
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], past), [[1, 2]]);
  assert.deepEqual(cpPick([d('ach big bank-1'), c], past), [[1, 2]]); // case and separators are not the text
  // the digits are the text; once by hand is not enough; links a rule made teach nothing
  assert.deepEqual(cpPick([d('ACH BIG BANK 2'), c], past), []);
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], past.slice(0, 1)), []);
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], [past[0], { ...past[0] }]), []); // one debit twice is once
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], taught('ACH BIG BANK 1', 8, 3, { creditDesc: 'ONLINE PAYMENT CONF', byHand: false })), []);
  // another card: not learned
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), { ...c, accountId: 7 }], past), []);
  // the same text also went to another card or a bank account, by hand or by rule, from this or another bank account: nothing
  for (const more of [taught('ACH BIG BANK 1', 7, 1), taught('ACH BIG BANK 1', 7, 1, { byHand: false }), taught('ACH BIG BANK 1', 3, 1),
    taught('ACH BIG BANK 1', 7, 1, { from: 3 })])
    assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], [...past, ...more]), [], JSON.stringify(more[0]));
  // a rule is the bank account's own: text linked from bank 3 says nothing about bank 2's debit, and the other way
  assert.deepEqual(cpPick([d('ACH BIG BANK 1'), c], taught('ACH BIG BANK 1', 8, 2, { from: 3, creditDesc: 'ONLINE PAYMENT CONF' })), []);
  assert.deepEqual(cpPick([d('ACH BIG BANK 1', { accountId: 3 }), c], past), []);
  // round 8: "ONLINE PAYMENT" learned on another bank account
  assert.deepEqual(cpPick(cpPair('ONLINE PAYMENT', 'PAYMENT THANK YOU', { dAcct: 3 }), taught('ONLINE PAYMENT')), []);
  assert.deepEqual(cpPick(cpPair('ONLINE PAYMENT', 'PAYMENT THANK YOU', { dAcct: 3 }), taught('ONLINE PAYMENT', 4, 2, { from: 3 })), [[1, 2]]);
  // a learned text naming another card's last four: never
  assert.deepEqual(cpPick(cpPair('ONLINE PMT TO CARD 5555', 'PAYMENT THANK YOU'), taught('ONLINE PMT TO CARD 5555')), []);
  // other numbers in a learned text are the text: an ID the issuer always sends links, another ID does not
  assert.deepEqual(cpPick(cpPair('ACH ISSUER EPAY PPD ID 5550001111', 'PAYMENT THANK YOU'), taught('ACH ISSUER EPAY PPD ID 5550001111')), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('ACH ISSUER EPAY PPD ID 5550009090', 'PAYMENT THANK YOU'), taught('ACH ISSUER EPAY PPD ID 5550001111')), []);
  for (const [text, was] of [['ONLINE PMT TO CARD #9090', 'ONLINE PMT TO CARD #4444'], ['ONLINE PMT TO CARD 12349090', 'ONLINE PMT TO CARD 12344444'],
    ['ONLINE PMT TO CRD9090', 'ONLINE PMT TO CRD4444'], ['ONLINE PMT TO CARD XXXXXXXX9090', 'ONLINE PMT TO CARD XXXXXXXX4444'], ['ONLINE PMT TO CARD 0301', 'ONLINE PMT TO CARD 4444'],
    ['ONLINE BANKING PAYMENT TO CRD 9090 CONF 1', 'ONLINE BANKING PAYMENT TO CRD 4444 CONF 1']])
    assert.deepEqual(cpPick(cpPair(text, 'PAYMENT THANK YOU'), taught(was)), [], text);
});

test('card payments: round 8 debits: once by hand, or never, a payee-less text does not link', () => {
  for (const text of ['ONLINE PAYMENT', 'ONLINE PMTS', 'WEB PMTS', 'ACH WITHDRAWAL', 'AUTO PAYMENT', 'AUTOMATIC PAYMENT', 'PAYMENT SENT', 'ONLINE PYMNT',
    'EXTERNAL WITHDRAWAL ONLINE PMT', 'PREAUTHORIZED DEBIT PAYMENT', 'BILL PAYMENT', 'ACH DEBIT', 'WEB PMT 1234']) {
    const pair = cpPair(text, 'PAYMENT THANK YOU');
    assert.deepEqual(cpPick(pair), [], `${text}: nothing known`);
    assert.deepEqual(cpPick(pair, taught(text, 4, 1)), [], `${text}: one hand link`);
    assert.deepEqual(cpPick(pair, taught(text, 4, 4, { byHand: false })), [], `${text}: rule links only`);
    assert.deepEqual(cpPick(pair, [...taught(text, 4, 1), ...taught(text, 4, 1, { from: 3 })]), [], `${text}: once here, once from bank 3`);
    // the owner's own exact pair, twice by hand: it links
    assert.deepEqual(cpPick(pair, taught(text)), [[1, 2]], `${text}: twice by hand`);
  }
  assert.deepEqual(cpPick(cpPair('ACH BIGCO EPAY', 'PAYMENT THANK YOU'), taught('ACH BIGCO EPAY', 4, 2, { from: 3 })), []);
  // the round 4 payees: no last four, no learned rule
  for (const d of ['ONLINE PMT TO X', 'ONLINE PAYMENT TO XX', 'ONLINE PAYMENT TO J', 'CO PAYMENT', 'ELEC PAYMENT', 'PHONE PAYMENT', 'INTERNET PAYMENT',
    'ONLINE PAYMENT TO 4444 SMITH', 'PAYMENT TO ACCT 1234', 'PAYMENT 💳 TO ☕', 'DISCOVER PMT TO X', 'CARD PMT 4444 TO J', 'DISCOVER CO PAYMENT'])
    for (const c of ['PAYMENT FROM CHK 2222', 'PAYMENT THANK YOU'])
      assert.deepEqual(cpPick(cpPair(d, c)), [], `${d} / ${c}`);
});

test('card payments: a last four counts only standalone, not the debit account\'s own, and only when one card has it', () => {
  const pick = (text: string, acc = cpAccounts, cardLastFours = new Map<number, Set<string>>(), cAcct = 4) =>
    cardPaymentPicks(cpPair(text, 'PAYMENT THANK YOU', { cAcct }), acc, [], new Set(), cpNames, new Map(), { cardLastFours }).map(p => [p.aId, p.bId]);
  // the end of a phone number, a dashed, dotted or spaced group of numbers, "#4444", a store's number
  for (const text of ['ACME UTILITY PAYMENT 800-555-4444', 'ONLINE PAYMENT 800 555 4444', 'ONLINE PAYMENT 800.555.4444', 'CARD PMT 4444 5678',
    'CARD PMT 1234-4444', 'ONLINE PMT REF 991 4444', 'ONLINE PMT CONF #4444', 'CORNER DRUG 4444 ANYTOWN', 'BILL PAYMENT TO CITY WATER 4444'])
    assert.deepEqual(pick(text), [], text);
  // the debit account's own number is never the card's, even when a card has it too
  const own: MatchAccount[] = [...cpAccounts, { id: 9, last4: '2222', creditCardId: 19 }];
  for (const text of ['ONLINE TRANSFER FROM CHK 2222 CONF 88123456', 'BILL PAYMENT FROM CHK 2222 TO CITY WATER', 'CARD PMT 2222'])
    assert.deepEqual(pick(text, own, new Map(), 9), [], text);
  // two cards with one last four, or another card's other number (a reissued card): neither; a number no one has blocks the name
  assert.deepEqual(pick('CARD PMT 4444', [...cpAccounts, { id: 9, last4: '4444', creditCardId: 19 }]), []);
  assert.deepEqual(pick('CARD PMT 4444', cpAccounts, new Map([[19, new Set(['4444'])]])), []);
  assert.deepEqual(pick('DISCOVER EPAYMENT TO CARD 9090'), []);
  // another card's number beside this one's
  for (const text of ['CARD PMT 4444 AND 5555', 'CARD PMT 4444 #5555', 'CARD PMT 4444 REF 12345555', 'NIMBUS GOLD ORBIT EPAYMENT 6666'])
    assert.deepEqual(pick(text), [], text);
});

test('card payments: a reference number or a date is not a last four', () => {
  for (const text of ['ONLINE PMT REF 4444', 'PAYMENT CONF: 4444', 'PMT ID 4444', 'PAYMENT NO. 4444', 'PAYMENT NUMBER 4444', 'ONLINE PMT # 4444',
    'PMT TRACE 4444', 'PAYMENT AUTH 4444', 'PMT CONFIRMATION 4444', 'ONLINE PMT REF: 4444', 'PAYMENT CONF# 4444', 'PMT TXN 4444'])
    assert.deepEqual(cpPick(cpPair(text, 'PAYMENT THANK YOU')), [], text);
  for (const text of ['CARD PMT 4444', 'ONLINE PMT TO CRD 4444 REF 12345678', 'CARD PMT 4444 CONF 88123456'])
    assert.deepEqual(cpPick(cpPair(text, 'PAYMENT THANK YOU')), [[1, 2]], text);
  // between two bank accounts too
  const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01', description: 'ONLINE TRANSFER CONF: 3333' });
  const cb = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02', description: 'DEPOSIT' });
  for (const text of ['ONLINE TRANSFER CONF: 3333', 'TRANSFER REF 3333', 'TRANSFER ID 3333'])
    assert.equal(transferAutoPicks(uniqueTransferPairs([{ ...d, description: text }, cb], cpAccounts), [{ ...d, description: text }, cb], cpAccounts, [], new Set()).length, 0, text);
  assert.equal(transferAutoPicks(uniqueTransferPairs([{ ...d, description: 'TRANSFER TO CHK 3333' }, cb], cpAccounts), [{ ...d, description: 'TRANSFER TO CHK 3333' }, cb], cpAccounts, [], new Set()).length, 1);
  // a number that reads as the date
  const acc: MatchAccount[] = [{ id: 2, last4: '2222', creditCardId: null }, { id: 9, last4: '0302', creditCardId: 19 }, { id: 10, last4: '2027', creditCardId: 20 }];
  const pick = (text: string, day: string, cAcct = 9, a = acc) => cardPaymentPicks([tx({ id: 1, accountId: 2, amountCents: -2500, postedDate: day, description: text }),
    tx({ id: 2, accountId: cAcct, amountCents: 2500, postedDate: day, description: 'PAYMENT THANK YOU' })], a, [], new Set(), new Map()).map(p => [p.aId, p.bId]);
  assert.deepEqual(pick('CHECKCARD 0302 CORNER SHOP', '2027-03-03'), []);
  for (const [text, day] of [['CHECKCARD 0225 CORNER SHOP', '2027-03-03'], ['POS PURCHASE 0225 HOTEL', '2027-03-20'], ['ONLINE PMT 0225', '2027-03-20'], ['CARD PMT 0302', '2027-03-01']] as const)
    assert.deepEqual(pick(text, day, 9, [acc[0], { id: 9, last4: text.match(/\d{4}/)![0], creditCardId: 19 }]), [], text);
  assert.deepEqual(pick('CARD PMT 0302', '2027-06-20'), [[1, 2]]);
  assert.deepEqual(pick('CARD PMT 2027', '2027-03-02', 10), []);
});

test('card payments: person-to-person, wallet, loan, insurance and tax debits never link, last four or not', () => {
  assert.equal(notCardPayment('ZELLE PAYMENT TO FRIEND'), true);
  assert.equal(notCardPayment('CASH APP*FRIEND'), true);
  assert.equal(notCardPayment('DISCOVER AUTO LOAN PMT'), true);
  assert.equal(notCardPayment('DISCOVER EPAYMENT'), false);
  for (const text of ['DISCOVER LN PMT', 'DISCOVER LENDING PMT', 'DISCOVER FINANCE PAYMENT', 'DISCOVER INS PREM PMT', 'GOLD COAST INSURANCE PMT'])
    assert.equal(notCardPayment(text), true, text);
  for (const text of ['DISCOVER AUTO LOAN PMT 4444', 'VENMO PAYMENT DISCOVER 1029384756', 'DISCOVER MORTGAGE PAYMENT 4444', 'ZELLE PAYMENT 4444',
    'DISCOVER LN PMT 4444', 'DISCOVER LENDING PMT 4444', 'DISCOVER FINANCE PAYMENT 4444', 'DISCOVER INSURANCE PMT 4444', 'IRS DIRECTPAY TAX 4444', 'US TREASURY TAX PMT 4444'])
    assert.deepEqual(cpPick(cpPair(text, 'PAYMENT THANK YOU')), [], text);
  const z = cpPair('ZELLE PAYMENT 4444', 'PAYMENT THANK YOU');
  assert.deepEqual(transferAutoPicks(uniqueTransferPairs(z, cpAccounts), z, cpAccounts, [], new Set()), []);
});

test('card payments: anything left in a debit naming the card is a payee, in any script or form', () => {
  for (const text of ['ONLINE PMT TO J S', 'ONLINE PAYMENT TO A B', 'ONLINE PAYMENT TO 株式会社', 'TO ÉÉÉ ÑÑ', 'ONLINE PAYMENT TO ÉÉÉ ÑÑ', 'ATT01 PAYMENT',
    'PAYMENT TO JD99', 'ADT123 AUTOPAY', 'ONLINE PMT TO ABC123', 'ONLINE PAYMENT TO NO ONE', 'ONLINE PAYMENT TO', 'PAYMENT FOR ONLINE', 'ONLINE PAYMENT Ö',
    'PAYMENT 2ND', 'ONLINE TRANSFER TO SAV', 'PAYMENT ONE', 'NO PAYMENT', 'GOLD COAST GYM PMT', 'PGE WEB AUTOPAY', 'RENT PAYMENT']) {
    assert.deepEqual(cpPick(cpPair(`CARD PMT 4444 ${text}`, 'PAYMENT THANK YOU')), [], `CARD PMT 4444 ${text}`);
    assert.deepEqual(cpPick(cpPair(`DISCOVER CARD 4444 ${text}`, 'PAYMENT THANK YOU')), [], `DISCOVER CARD 4444 ${text}`);
  }
  // the card's own name beside its number is no payee
  assert.deepEqual(cpPick(cpPair('NIMBUS GOLD ONLINE PMT 6666', 'PAYMENT THANK YOU', { cAcct: 6 })), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('NIMBUS PLATINUM ONLINE PMT 6666', 'PAYMENT THANK YOU', { cAcct: 6 })), []);
});

test('card payments: one to one: any other row of the amount near either side is a tie, left to suggestions', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'ONLINE PAYMENT TO CRD 6666' });
  const c6 = tx({ id: 2, accountId: 6, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const other = (o: Partial<MatchTxn>) => tx({ id: 3, accountId: 7, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU', ...o });
  const learned = taught('NIMBUS CREDIT CRD EPAY', 6);
  const dL = { ...d, description: 'NIMBUS CREDIT CRD EPAY' };
  for (const dd of [d, dL]) {
    assert.deepEqual(cpPick([dd, c6], learned), [[1, 2]], dd.description);
    // a credit of the amount on another card, on this card's other account, on a bank account, or on this card, near the debit, whatever its text
    for (const o of [{}, { description: 'ONLINE TRANSFER RECEIVED' }, { accountId: 8 }, { accountId: 3, description: 'DEPOSIT' }, { accountId: 6 }, { postedDate: '2027-03-07' },
      { postedDate: '2027-02-25' }] as Partial<MatchTxn>[])
      assert.deepEqual(cpPick([dd, c6, other(o)], learned), [], `${dd.description} ${JSON.stringify(o)}`);
    // a debit of the amount near the credit, on this or another bank account, whatever it says
    for (const o of [{ accountId: 2 }, { accountId: 3 }, { accountId: 2, description: 'ONLINE PAYMENT TO CRD 7777' }, { accountId: 3, description: 'BILLPAY ONLINE' }] as Partial<MatchTxn>[])
      assert.deepEqual(cpPick([dd, c6, other({ amountCents: -50000, postedDate: '2027-03-01', ...o })], learned), [], `${dd.description} debit ${JSON.stringify(o)}`);
    // one the user unlinked by hand still counts; a linked one, one a day further out, or a cent apart does not
    assert.deepEqual(cpPick([dd, c6, other({})], learned, new Set([3])), []);
    for (const o of [{ matchStatus: 'matched' }, { postedDate: '2027-03-08' }, { amountCents: 50001 }] as Partial<MatchTxn>[])
      assert.deepEqual(cpPick([dd, c6, other(o)], learned), [[1, 2]], `${dd.description} ${JSON.stringify(o)}`);
  }
  // the same amount to two cards the same week: each could be the other's, so neither links
  const dZ = tx({ id: 11, accountId: 2, amountCents: -100000, postedDate: '2027-03-02', description: 'CARD PMT 4444' });
  const dO = tx({ id: 12, accountId: 2, amountCents: -100000, postedDate: '2027-03-03', description: 'CARD PMT 5555' });
  const cZ = tx({ id: 13, accountId: 4, amountCents: 100000, postedDate: '2027-03-02', description: 'PAYMENT THANK YOU' });
  const cO = tx({ id: 14, accountId: 5, amountCents: 100000, postedDate: '2027-03-04', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([dZ, dO, cZ, cO]), []);
  assert.deepEqual(cpPick([dZ, dO, cZ]), []);
  assert.deepEqual(cpPick([dZ, cZ, cO]), []);
  assert.deepEqual(cpPick([dZ, cZ]), [[11, 13]]);
  assert.deepEqual(cpPick([dO, cO]), [[12, 14]]);
  // two debits naming one card, a split payment: nothing to choose by
  assert.deepEqual(cpPick([dZ, { ...dZ, id: 15, accountId: 3, postedDate: '2027-03-01' }, cZ]), []);
  const split = [{ ...dZ, id: 16, amountCents: -60000 }, { ...dZ, id: 17, amountCents: -40000 }];
  assert.deepEqual(cpPick([...split, cZ]), []);
  // a bank reversal of the payment on the debit's own account is no other candidate credit
  assert.deepEqual(cpPick([dZ, cZ, tx({ id: 18, accountId: 2, amountCents: 100000, postedDate: '2027-03-04', description: 'RETURNED ITEM' })]), [[11, 13]]);
});

test('card payments: pending rows are rivals, though never linked', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -20000, postedDate: '2027-03-02', description: 'CARD PMT 4444' });
  const c = tx({ id: 2, accountId: 4, amountCents: 20000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const pick = (rows: MatchTxn[], pending: MatchTxn[], history: PastTransfer[] = []) =>
    cardPaymentPicks(rows, cpAccounts, history, new Set(), cpNames, new Map(), { pending }).map(p => [p.aId, p.bId]);
  assert.deepEqual(pick([d, c], []), [[1, 2]]);
  const p = (o: Partial<MatchTxn>) => tx({ id: 3, accountId: 2, amountCents: -20000, postedDate: '2027-03-03', description: 'ONLINE PAYMENT', ...o });
  for (const o of [{}, { accountId: 3 }, { description: 'CARD PMT 5555' }, { accountId: 4, amountCents: 20000, description: 'PAYMENT THANK YOU' },
    { accountId: 5, amountCents: 20000, description: 'PAYMENT THANK YOU' }, { accountId: 3, amountCents: 20000, description: 'DEPOSIT' }] as Partial<MatchTxn>[])
    assert.deepEqual(pick([d, c], [p(o)]), [], JSON.stringify(o));
  for (const o of [{ amountCents: -20001 }, { postedDate: '2027-03-09' }] as Partial<MatchTxn>[])
    assert.deepEqual(pick([d, c], [p(o)]), [[1, 2]], JSON.stringify(o));
  const w = { ...d, description: 'ACH BIGCO EPAY' };
  assert.deepEqual(pick([w, c], [], taught('ACH BIGCO EPAY')), [[1, 2]]);
  assert.deepEqual(pick([w, c], [p({})], taught('ACH BIGCO EPAY')), []);
  // a pending row is never linked itself
  assert.deepEqual(pick([c], [d]), []);
});

test('card payments: existing links are never rewritten, and a pair the user unlinked stays unlinked', () => {
  const [d, c] = cpPair('CARD PMT 4444', 'PAYMENT THANK YOU');
  assert.deepEqual(cpPick([d, c]), [[1, 2]]);
  assert.deepEqual(cpPick([d, c], [], new Set([1])), []);
  assert.deepEqual(cpPick([d, c], [], new Set([2])), []);
  for (const s of ['matched', 'ignored'])
    for (const [a, b] of [[{ ...d, matchStatus: s }, c], [d, { ...c, matchStatus: s }]])
      assert.deepEqual(cpPick([a, b]), [], s);
  // a debit naming one card never takes another card's credit, before or after the right pair links
  const c6 = tx({ id: 3, accountId: 6, amountCents: 30000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([d, c6]), []);
  assert.deepEqual(cpPick([d, { ...c, matchStatus: 'matched' }, c6]), []);
});

/** A small seeded random source (mulberry32), so the generated cases are the same on every run. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('card payments: generated card credits link only as an exact issuer or learned form with no foreign number', () => {
  const rnd = seeded(321);
  const pickOf = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const WORDS = ['payment', 'thank', 'you', 'autopay', 'online', 'mobile', 'received', 'pmt', 'pymt', 'bal', 'balance', 'transfer', 'xfer', 'rtn', 'returned',
    'paypal', 'pypl', 'merch', 'fee', 'credit', 'from', 'chk', 'acct', 'cash', 'adv', 'over', 'reversal', 'nsf', 'points', 'thankyou', 'directpay', 'ach', 'deposit'];
  const SEPS = [' ', ' ', ' ', '-', '.', '  ', '/', ',', '*', '#', ' - '];
  const NUMS = ['2222', '222', '22', '9876', '98-76', '98 76', '987', '4444', '12', '03/02', '1', '...222', 'XXXX9876', '3333', '０３'];
  const BUILT = ['PAYMENT THANK YOU', 'AUTOPAY PAYMENT THANK YOU', 'ONLINE PAYMENT THANK YOU', 'MOBILE PAYMENT THANK YOU', 'PAYMENT RECEIVED THANK YOU'];
  const LEARNED = 'PAYMENT FROM CHK 2222'; // a credit text the owner linked by hand on card 4
  const past = [...taught('ACH BIGCO EPAY'), ...taught('OLD PMT', 4, 1, { creditDesc: LEARNED })];
  const allowed = new Set([...BUILT.map(s => s.toLowerCase()), 'payment from chk']);
  // The test's own reading of rules 1 and 2 (ASCII inputs): letters only, and every 3+ digit run, groups split by ' ', '-' or '.' joined, ends 2222.
  const form = (s: string) => s.toLowerCase().replace(/[０-９0-9]+/g, '').replace(/[^a-z]+/g, ' ').trim();
  const numsOk = (s: string) => (s.normalize('NFKC').replace(/(\d)[ .-](?=\d)/g, '$1').match(/\d{3,}/g) ?? []).every(r => '2222'.endsWith(r));
  const texts: string[] = [];
  for (let i = 0; i < 400; i++) {
    const r = rnd();
    let parts: string[];
    if (r < 0.2) parts = pickOf([...BUILT, LEARNED]).split(' ').map(w => (rnd() < 0.5 ? w.toLowerCase() : w)); // an exact form, case changed
    else parts = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => (rnd() < 0.75 ? pickOf(WORDS) : pickOf(NUMS)));
    if (rnd() < 0.35) parts.splice(Math.floor(rnd() * (parts.length + 1)), 0, pickOf(NUMS)); // a number anywhere
    texts.push(parts.reduce((s, w, j) => (j ? s + pickOf(SEPS) + w : w), '').toUpperCase());
  }
  let linked = 0, refusedForm = 0, refusedNumber = 0;
  for (const c of texts) {
    for (const d of ['CARD PMT 4444', 'ACH BIGCO EPAY']) {
      const got = cpPick(cpPair(d, c), past).length > 0;
      const ok = allowed.has(form(c)) && numsOk(c);
      if (got) assert.ok(ok, `linked "${d}" / "${c}"`);
      // an exact form with no number at all always links
      if (allowed.has(form(c)) && !/[0-9０-９]/.test(c)) assert.ok(got, `missed "${d}" / "${c}"`);
      if (got) linked++; else if (!allowed.has(form(c))) refusedForm++; else refusedNumber++;
    }
  }
  assert.ok(linked >= 40 && refusedForm >= 200 && refusedNumber >= 5, `linked ${linked}, refused by form ${refusedForm}, by number ${refusedNumber}`);
});

test('card payments: generated debits with no last four of the card and nothing learned never link', () => {
  const rnd = seeded(4444);
  const pickOf = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
  const WORDS = ['online', 'mobile', 'web', 'payment', 'payments', 'pmt', 'pmts', 'pymt', 'pymnt', 'autopay', 'auto', 'automatic', 'epay', 'e', 'ach', 'debit',
    'withdrawal', 'sent', 'bill', 'pay', 'transfer', 'xfer', 'to', 'from', 'card', 'crd', 'credit', 'discover', 'nimbus', 'gold', 'orbit', 'nova', 'preauthorized',
    'external', 'banking', 'conf', 'ref', 'id', 'thank', 'you', 'directpay', 'one', 'time', 'chk', 'acct', 'xxxx'];
  const SEPS = [' ', ' ', '-', '.', '*', '#', ' / '];
  const NUMS = ['2222', '9876', '1234', '12', '987', '0302', '5550001111', '12344444', '#4444', 'REF 4444', '800-555-4444'];
  for (let i = 0; i < 300; i++) {
    const parts = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => (rnd() < 0.8 ? pickOf(WORDS) : pickOf(NUMS)));
    const d = parts.reduce((s, w, j) => (j ? s + pickOf(SEPS) + w : w), '').toUpperCase();
    // the card's last four can only come from a reference, a longer number or a phone number here: none names it
    assert.deepEqual(cpPick(cpPair(d, 'PAYMENT THANK YOU')), [], d);
    assert.deepEqual(cpPick(cpPair(d, 'PAYMENT THANK YOU', { cAcct: 6 })), [], `${d} (card 16)`);
  }
});

// ---- Personal by precedent ----
test('normDesc', () => assert.equal(normDesc('ACME #4412 -- New York'), 'acme new york'));
const hist = (id: number, by: string, over: Partial<PrecedentRow> = {}): PrecedentRow => ({ id, accountId: 1, amountCents: -700, description: `CAFE LUNA #${id}`, matchStatus: 'matched', links: [{ kind: 'personal', refId: 0, amountCents: 700, matchedBy: by }], ...over });
const row = (over: Partial<MatchTxn> = {}) => tx({ id: 900, amountCents: -750, postedDate: '2027-02-05', description: 'CAFE LUNA #77', ...over });
test('precedent: two user personals link, one suggests, none does nothing', () => {
  assert.deepEqual(precedentPlan([row()], [hist(1, 'user'), hist(2, 'user')], []).auto, [900]);
  const one = precedentPlan([row()], [hist(1, 'user')], []);
  assert.deepEqual([one.auto, [...one.suggest]], [[], [[900, 1]]]);
  const none = precedentPlan([row()], [], []);
  assert.deepEqual([none.auto, [...none.suggest]], [[], []]);
});
test('precedent: a conflicting link, an ignored row, a long number, few letters or a known shop block it; auto links do not count', () => {
  const h = [hist(1, 'user'), hist(2, 'user')];
  const conflict = hist(3, 'user', { links: [{ kind: 'transfer', refId: 9, amountCents: 700, matchedBy: 'user' }] });
  assert.equal(precedentPlan([row()], [...h, conflict], []).auto.length, 0);
  assert.equal(precedentPlan([row()], [...h, hist(4, 'user', { matchStatus: 'ignored', links: [{ kind: 'ignore', refId: 0, amountCents: 700 }] })], []).auto.length, 0);
  assert.equal(precedentPlan([row({ description: 'CAFE LUNA 12345678' })], [hist(1, 'user', { description: 'CAFE LUNA 12345678' }), hist(2, 'user', { description: 'CAFE LUNA 12345679' })], []).auto.length, 0);
  assert.equal(precedentPlan([row({ description: 'AB 12' })], [hist(1, 'user', { description: 'AB 1' }), hist(2, 'user', { description: 'AB 2' })], []).auto.length, 0);
  assert.equal(precedentPlan([row()], h, ['Cafe Luna']).auto.length, 0);
  const p = precedentPlan([row()], [hist(1, 'auto:precedent'), hist(2, 'auto:precedent'), hist(3, 'rule:4')], []);
  assert.deepEqual([p.auto, [...p.suggest]], [[], []]);
  assert.equal(precedentPlan([row({ accountId: 2 })], h, []).auto.length, 0);
});
test('precedent: the amount must be near the precedent rows (10% or $5, whichever is more)', () => {
  const h = [hist(1, 'user'), hist(2, 'user')]; // both -700
  assert.deepEqual(precedentPlan([row({ amountCents: -1200 })], h, []).auto, [900]);          // 500 away: inside $5
  assert.equal(precedentPlan([row({ amountCents: -1250 })], h, []).auto.length, 0);           // 550 away
  assert.equal(precedentPlan([row({ amountCents: -1250 })], h, []).suggest.size, 0);
  const big = [hist(1, 'user', { amountCents: -20000 }), hist(2, 'user', { amountCents: -20000 })];
  assert.deepEqual(precedentPlan([row({ amountCents: -21900 })], big, []).auto, [900]);       // 1900 away: inside 10%
  assert.equal(precedentPlan([row({ amountCents: -23000 })], big, []).auto.length, 0);        // 3000 away: more than 10%
});
