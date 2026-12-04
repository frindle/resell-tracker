// Pure tests for the auto-fixes in autofix.ts and the match.ts pieces they use. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedSwap, nearNumberPick, rewardsAutoPick, transferAutoPicks, cardPaymentPicks, saysPayment, notCardPayment, precedentPlan, normDesc, type SwapInput, type PrecedentRow, type PastTransfer } from './autofix.ts';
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

test('card payments: saysPayment reads pay words, not wallets', () => {
  assert.equal(saysPayment('MOBILE PAYMENT - THANK YOU'), true);
  assert.equal(saysPayment('ONETIMEPAYMENT'), true);
  assert.equal(saysPayment('ACH NIMBUS EPAYMENT 0042'), true);
  assert.equal(saysPayment('AUTOPAY 1234'), true);
  assert.equal(saysPayment('AMAZON PAY'), false);
  assert.equal(saysPayment('ACH ORBIT CORP'), false);
  // a fee, a reversal, a refund, interest, an adjustment or cash back is not a payment, whatever else it says
  for (const text of ['LATE PAYMENT FEE REVERSAL', 'PAYMENT REVERSAL', 'RETURNED PAYMENT FEE', 'PAYMENT REFUND', 'INTEREST CHARGE PAYMENT',
    'CREDIT ADJ PAYMENT', 'PAYMENT ADJUSTMENT', 'CASHBACK PAYMENT', 'CASH BACK PAYMENT'])
    assert.equal(saysPayment(text), false, text);
  // nor a returned (NSF) payment, a merchant's or a wallet's payment, a balance transfer, an overpayment or a dispute
  for (const text of ['AMAZON PAYMENTS', 'PAYPAL PAYMENT', 'MERCHANT PAYMENT RECEIVED', 'RETURNED PAYMENT', 'NSF PAYMENT', 'BALANCE TRANSFER PAYMENT',
    'OVERPAYMENT CREDIT', 'PAYMENT RETURN', 'PAYMENT REVERSED NSF', 'CHARGEBACK PAYMENT', 'CASH ADVANCE PAYMENT', 'REWARDS PAYMENT', 'VENMO PAYMENT',
    'AMZN MKTP PAYMENT', 'PROVISIONAL CREDIT DISPUTE PAYMENT'])
    assert.equal(saysPayment(text), false, text);
});

test('card payments: a pair with nothing known about the debit is never linked, even when unique', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -12345, postedDate: '2027-03-02', description: 'NIMBUS GOLD EPAYMENT' });
  const c = tx({ id: 2, accountId: 6, amountCents: 12345, postedDate: '2027-03-01', description: 'MOBILE PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([d, c]), [[1, 2]]);
  // "NIMBUS" alone is on two cards; a bill or P2P payment; a debit naming another card: all left as suggestions
  for (const text of ['ACH NIMBUS EPAYMENT', 'ZELLE PAYMENT TO FRIEND', 'ORBIT EPAYMENT', 'NIMBUS GOLD ORBIT EPAYMENT', 'ACH BIG BANK'])
    assert.deepEqual(cpPick([{ ...d, description: text }, c]), [], text);
  // the card credit is not a payment (a refund): never
  assert.deepEqual(cpPick([d, { ...c, description: 'ORBIT RETAIL REFUND' }]), []);
  // a row the user unlinked by hand is left alone
  assert.deepEqual(cpPick([d, c], [], new Set([1])), []);
  // a credit on a bank account is not a card payment here (transferAutoPicks handles it)
  assert.deepEqual(cpPick([d, { ...c, accountId: 3 }]), []);
  // the debit could be a plain transfer to a bank account the same week: not certain
  const dep = tx({ id: 3, accountId: 3, amountCents: 12345, postedDate: '2027-03-02', description: 'DEPOSIT' });
  assert.deepEqual(cpPick([d, c, dep]), []);
});

test('card payments: the debit names the card by a pay word and a word no other card has, or by last four', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-03-02', description: 'DISCOVER ONLINE PMT' });
  const c = tx({ id: 2, accountId: 4, amountCents: 5000, postedDate: '2027-03-01', description: 'PAYMENT' });
  assert.deepEqual(cpPick([d, c]), [[1, 2]]);
  // the card's word without a pay word could be a purchase
  assert.deepEqual(cpPick([{ ...d, description: 'TO DISCOVER CARD' }, c]), []);
  // last four, on either side; on the debit with a pay or transfer word
  for (const text of ['CARD PMT 4444', 'TRANSFER TO CARD 4444'])
    assert.deepEqual(cpPick([{ ...d, description: text }, c]), [[1, 2]], text);
  for (const text of ['TO CARD 4444', 'CORNER DRUG 4444 ANYTOWN', 'ONLINE PMT CONF #4444'])
    assert.deepEqual(cpPick([{ ...d, description: text }, c]), [], text);
  assert.deepEqual(cpPick([{ ...d, description: 'ONLINE PMT' }, { ...c, description: 'PAYMENT FROM 2222' }]), [[1, 2]]);
  // the card naming the bank vouches only for a debit that says payment and is not a person-to-person one
  for (const text of ['TO CARD', 'ZELLE PAYMENT TO FRIEND'])
    assert.deepEqual(cpPick([{ ...d, description: text }, { ...c, description: 'PAYMENT FROM CHK 2222' }]), [], text);
  // the transfer step, where the pair is unique, leaves every payment to a card to this one
  const step1 = (dd: string, cd = 'PAYMENT FROM CHK 2222') => { const t = [{ ...d, description: dd }, { ...c, description: cd }]; return transferAutoPicks(uniqueTransferPairs(t, cpAccounts), t, cpAccounts, [], new Set()).length; };
  assert.deepEqual([step1('ONLINE PMT'), step1('TO CARD'), step1('ZELLE PAYMENT TO FRIEND'), step1('CARD PMT 4444', 'PAYMENT')], [0, 0, 0, 0]);
  // a card credit that is not a payment (a return) never links, whatever the debit says
  assert.equal(step1('CARD PMT 4444', 'CORNER SHOP RETURN'), 0);
  assert.deepEqual(cpPick([{ ...d, description: 'CARD PMT 4444' }, { ...c, description: 'CORNER SHOP RETURN' }]), []);
  // a store card named after a shop: a purchase there is not its payment, and neither is an unnamed payment
  const buy = tx({ id: 3, accountId: 2, amountCents: -6420, postedDate: '2027-03-01', description: 'ORBIT.COM*AB1CD2 ORBIT.COM/BILL' });
  const real = tx({ id: 4, accountId: 3, amountCents: -6420, postedDate: '2027-03-02', description: 'SYNCB ONLINE PMT' });
  const cO = tx({ id: 5, accountId: 5, amountCents: 6420, postedDate: '2027-03-02', description: 'PAYMENT - THANK YOU' });
  assert.deepEqual(cpPick([buy, real, cO]), []);
});

test('card payments: the same amount to two cards the same week links each to its own card', () => {
  const dZ = tx({ id: 1, accountId: 2, amountCents: -100000, postedDate: '2027-03-02', description: 'DISCOVER EPAYMENT' });
  const dO = tx({ id: 2, accountId: 2, amountCents: -100000, postedDate: '2027-03-03', description: 'ORBIT NOVA ONLINE PMT' });
  const cZ = tx({ id: 3, accountId: 4, amountCents: 100000, postedDate: '2027-03-02', description: 'PAYMENT' });
  const cO = tx({ id: 4, accountId: 5, amountCents: 100000, postedDate: '2027-03-02', description: 'ONETIMEPAYMENT' });
  assert.deepEqual(cpPick([dZ, dO, cZ, cO]).sort(), [[1, 3], [2, 4]]);
  // two debits that both name the same card: nothing to choose by, nothing linked
  const dZ2 = tx({ id: 5, accountId: 3, amountCents: -100000, postedDate: '2027-03-01', description: 'DISCOVER EPAYMENT' });
  assert.deepEqual(cpPick([dZ, dZ2, cZ]), []);
});

test('card payments: learned from the debit text the user linked, from this bank account, to this card only', () => {
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 8, debitDesc: 'ACH BIG BANK 1', creditDesc: 'ONLINE PAYMENT' }];
  const d = tx({ id: 1, accountId: 2, amountCents: -9000, postedDate: '2027-03-02', description: 'ACH BIG BANK 2' });
  const c = tx({ id: 2, accountId: 6, amountCents: 9000, postedDate: '2027-03-01', description: 'ONLINE PAYMENT CONF' });
  assert.deepEqual(cpPick([d, c], past), [[1, 2]]); // account 8 is card 16 too
  assert.deepEqual(cpPick([d, { ...c, accountId: 7 }], past), []); // another card: not learned
  // the same debit text also went to another card, or to a bank account: it names no one card
  assert.deepEqual(cpPick([d, c], [...past, { ...past[0], creditAccountId: 7 }]), []);
  assert.deepEqual(cpPick([d, c], [...past, { ...past[0], creditAccountId: 3 }]), []);
  // another debit of the amount the same week, on the same bank account too, leaves a choice: nothing linked
  const toSav = tx({ id: 3, accountId: 2, amountCents: -9000, postedDate: '2027-03-01', description: 'TO SAVINGS' });
  assert.deepEqual(cpPick([d, c, toSav], past), []);
  assert.deepEqual(cpPick([d, c, { ...toSav, accountId: 3 }], past), []);
  // with nothing known on either debit, the tie stays
  assert.deepEqual(cpPick([{ ...d, description: 'ACH OTHER' }, c, toSav], past), []);
  // a rule is the bank account's own: the text linked from bank 3 says nothing about bank 2's debit
  assert.deepEqual(cpPick([d, c], [{ ...past[0], debitAccountId: 3 }]), []);
  assert.deepEqual(cpPick([{ ...d, accountId: 3 }, c], past), []);
  // but the same text linked from bank 3 to another card still names no one card
  assert.deepEqual(cpPick([d, c], [...past, { ...past[0], debitAccountId: 3, creditAccountId: 7 }]), []);
  // text that names no payee is never learned, however often it was linked
  for (const text of ['ONLINE PAYMENT', 'ONLINE PMT', 'WEB PMT 1234', 'ACH DEBIT', 'ONLINE BANKING PAYMENT TO CRD 9090'])
    assert.deepEqual(cpPick([{ ...d, description: text }, c], [{ ...past[0], debitDesc: text }, { ...past[0], debitDesc: text }]), [], text);
});

test('card payments: a word shared with a card that has no account here is no one card\'s own', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'DISCOVER EPAYMENT' });
  const c = tx({ id: 2, accountId: 4, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([d, c], [], new Set(), new Map([[14, 'Discover Ruby']])), [[1, 2]]);
  const two = new Map([[14, 'Discover Ruby'], [18, 'Discover Opal']]);
  assert.deepEqual(cpPick([d, c], [], new Set(), two), []);
  assert.deepEqual(cpPick([{ ...d, description: 'DISCOVER RUBY EPAYMENT' }, c], [], new Set(), two), [[1, 2]]);
});

test('card payments: a number that reads as the date is not a last four', () => {
  const acc: MatchAccount[] = [{ id: 2, last4: '2222', creditCardId: null }, { id: 9, last4: '0302', creditCardId: 19 }, { id: 10, last4: '2027', creditCardId: 20 }];
  const pick = (t: MatchTxn[]) => cardPaymentPicks(t, acc, [], new Set(), new Map()).map(p => [p.aId, p.bId]);
  const buy = tx({ id: 1, accountId: 2, amountCents: -2500, postedDate: '2027-03-03', description: 'CHECKCARD 0302 CORNER SHOP' });
  const c = tx({ id: 2, accountId: 9, amountCents: 2500, postedDate: '2027-03-04', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(pick([buy, c]), []);
  assert.deepEqual(transferAutoPicks(uniqueTransferPairs([buy, c], acc), [buy, c], acc, [], new Set()), []);
  // a purchase can post weeks after its printed date, and even a pay word does not make the date a last four
  for (const [text, day] of [['CHECKCARD 0225 CORNER SHOP', '2027-03-03'], ['POS PURCHASE 0225 HOTEL', '2027-03-20'], ['ONLINE PMT 0225', '2027-03-20'], ['CARD PMT 0302', '2027-03-01']] as const) {
    const a2: MatchAccount[] = [acc[0], { id: 9, last4: text.match(/\d{4}/)![0], creditCardId: 19 }];
    const t = [{ ...buy, description: text, postedDate: day }, { ...c, postedDate: day }];
    assert.deepEqual(cardPaymentPicks(t, a2, [], new Set(), new Map()), [], text);
  }
  // the same number well away from the date is the account
  assert.deepEqual(pick([{ ...buy, description: 'CARD PMT 0302', postedDate: '2027-06-20' }, { ...c, postedDate: '2027-06-21' }]), [[1, 2]]);
  assert.deepEqual(pick([{ ...buy, description: 'CARD PMT 0302', postedDate: '2027-04-02' }, { ...c, postedDate: '2027-04-03' }]), [[1, 2]]);
  // the row's year
  assert.deepEqual(pick([{ ...buy, description: 'CARD PMT 2027' }, { ...c, accountId: 10 }]), []);
});

test('card payments: person-to-person, wallet and loan debits never link by card name or last four', () => {
  assert.equal(notCardPayment('ZELLE PAYMENT TO FRIEND'), true);
  assert.equal(notCardPayment('CASH APP*FRIEND'), true);
  assert.equal(notCardPayment('DISCOVER AUTO LOAN PMT'), true);
  assert.equal(notCardPayment('DISCOVER EPAYMENT'), false);
  for (const text of ['DISCOVER LN PMT', 'DISCOVER LENDING PMT', 'DISCOVER FINANCE PAYMENT', 'DISCOVER INS PREM PMT', 'GOLD COAST INSURANCE PMT'])
    assert.equal(notCardPayment(text), true, text);
  const c = tx({ id: 2, accountId: 4, amountCents: 30000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  for (const text of ['DISCOVER AUTO LOAN PMT', 'VENMO PAYMENT DISCOVER 1029384756', 'DISCOVER MORTGAGE PAYMENT', 'ZELLE PAYMENT 4444',
    'DISCOVER LN PMT 4444', 'DISCOVER LENDING PMT', 'DISCOVER FINANCE PAYMENT', 'DISCOVER INSURANCE PMT', 'DISCOVER INS PREM PMT'])
    assert.deepEqual(cpPick([tx({ id: 1, accountId: 2, amountCents: -30000, postedDate: '2027-03-02', description: text }), c]), [], text);
  // nor in the transfer step
  const z = [tx({ id: 3, accountId: 2, amountCents: -30000, postedDate: '2027-03-02', description: 'ZELLE PAYMENT 4444' }), c];
  assert.deepEqual(transferAutoPicks(uniqueTransferPairs(z, cpAccounts), z, cpAccounts, [], new Set()), []);
  assert.deepEqual(cpPick([{ ...z[0], description: 'CARD PMT 4444' }, c]), [[3, 2]]);
});

test('card payments: credit text matching a past link says nothing about the debit', () => {
  // the user once linked checking 2 to card 4 with the credit text "PAYMENT THANK YOU"
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 4, debitDesc: 'ONLINE PMT DISCOVER', creditDesc: 'PAYMENT THANK YOU' }];
  const loan = tx({ id: 1, accountId: 2, amountCents: -35000, postedDate: '2027-03-01', description: 'AUTO LOAN DEBIT' });
  const real = tx({ id: 2, accountId: 3, amountCents: -35000, postedDate: '2027-03-02', description: 'EXTERNAL TRANSFER' });
  const c = tx({ id: 3, accountId: 4, amountCents: 35000, postedDate: '2027-03-02', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([loan, real, c], past), []);
  assert.deepEqual(cpPick([loan, c], past), []);
  // nor in the transfer step, where the pair is unique
  assert.deepEqual(transferAutoPicks(uniqueTransferPairs([loan, c], cpAccounts), [loan, c], cpAccounts, past, new Set()), []);
  // the debit text the user linked still counts
  const same = { ...loan, description: 'ONLINE PMT DISCOVER' };
  assert.deepEqual(cpPick([same, c], past), [[1, 3]]);
  // between two bank accounts the credit text still counts
  const bank: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 3, debitDesc: 'X', creditDesc: 'DEPOSIT FROM CHK' }];
  const d2 = tx({ id: 4, accountId: 2, amountCents: -1500, postedDate: '2027-03-01', description: 'ONLINE XFER' }), c2 = tx({ id: 5, accountId: 3, amountCents: 1500, postedDate: '2027-03-01', description: 'DEPOSIT FROM CHK' });
  assert.equal(transferAutoPicks(uniqueTransferPairs([d2, c2], cpAccounts), [d2, c2], cpAccounts, bank, new Set()).length, 1);
  // but text with no letters left (only numbers) says nothing, either side
  const numOnly: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 3, debitDesc: '#120394', creditDesc: '#77' }];
  const d3 = { ...d2, description: '0001' }, c3 = { ...c2, description: '5521' };
  assert.equal(transferAutoPicks(uniqueTransferPairs([d3, c3], cpAccounts), [d3, c3], cpAccounts, numOnly, new Set()).length, 0);
  // a store or reference number is not the other account's last four
  const d4 = { ...d2, description: 'TRANSFER REF #3333' };
  assert.equal(transferAutoPicks(uniqueTransferPairs([d4, c2], cpAccounts), [d4, c2], cpAccounts, [], new Set()).length, 0);
  assert.equal(transferAutoPicks(uniqueTransferPairs([{ ...d4, description: 'TRANSFER TO 3333' }, c2], cpAccounts), [{ ...d4, description: 'TRANSFER TO 3333' }, c2], cpAccounts, [], new Set()).length, 1);
});

test('card payments: a card name word must come with the rest of that card\'s name', () => {
  // "gold" is only card 16's, but a gym called Gold Coast is not card 16
  const c6 = tx({ id: 2, accountId: 6, amountCents: 4000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const c7 = { ...c6, accountId: 7 };
  for (const [text, c] of [['GOLD COAST GYM PMT', c6], ['PLATINUM FITNESS ONLINE PMT', c7]] as const)
    assert.deepEqual(cpPick([tx({ id: 1, accountId: 2, amountCents: -4000, postedDate: '2027-03-02', description: text }), c]), [], text);
  assert.deepEqual(cpPick([tx({ id: 1, accountId: 2, amountCents: -4000, postedDate: '2027-03-02', description: 'NIMBUS PLATINUM ONLINE PMT' }), c7]), [[1, 2]]);
});

test('card payments: weak evidence (learned text, card names the bank) needs the debit to have no rival card credit', () => {
  const c7 = tx({ id: 11, accountId: 7, amountCents: 50000, postedDate: '2027-03-01', description: 'PAYMENT THANK YOU' });
  const c6 = tx({ id: 12, accountId: 6, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const d = tx({ id: 10, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'NIMBUS CREDIT CRD EPAY PPD ID 9999999999' });
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 6, debitDesc: 'NIMBUS CREDIT CRD EPAY PPD ID 9999999999', creditDesc: 'x' }];
  assert.deepEqual(cpPick([d, c7, c6], past), []);
  assert.deepEqual(cpPick([d, c6], past), [[10, 12]]);
  const d2 = { ...d, description: 'ONLINE PMT' };
  const c6b = { ...c6, description: 'PAYMENT FROM CHK 2222' };
  assert.deepEqual(cpPick([d2, c7, c6b]), []);
  assert.deepEqual(cpPick([d2, c6b]), [[10, 12]]);
  // a debit naming the issuer of two cards is not generic: the card naming the bank does not vouch for it
  assert.deepEqual(cpPick([{ ...d2, description: 'NIMBUS ONLINE PMT' }, c6b]), []);
});

test('card payments: a tier word alone is not a card name', () => {
  const nm = new Map(cpNames); nm.set(6, ['Nimbus Gold', 'Gold Card']); nm.set(7, ['Nimbus Platinum', 'Platinum Card']);
  const pick = (t: MatchTxn[]) => cardPaymentPicks(t, cpAccounts, [], new Set(), nm, new Map()).map(p => [p.aId, p.bId]);
  const mk = (text: string, acc: number) => [tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: text }), tx({ id: 2, accountId: acc, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' })];
  assert.deepEqual(pick(mk('GOLD STAR PLUMBING PMT', 6)), []);
  assert.deepEqual(pick(mk('PLATINUM ROOFING ONLINE PAYMENT', 7)), []);
  assert.deepEqual(pick(mk('NIMBUS GOLD ONLINE PMT', 6)), [[1, 2]]);
});

test('card payments: directpay and "from account ending in" credits link', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -70000, postedDate: '2027-03-02', description: 'DISCOVER E-PAYMENT 4444' });
  assert.deepEqual(cpPick([d, tx({ id: 2, accountId: 4, amountCents: 70000, postedDate: '2027-03-03', description: 'DIRECTPAY FULL BALANCE' })]), [[1, 2]]);
  const d2 = { ...d, description: 'ONLINE TRANSFER' };
  assert.deepEqual(cpPick([d2, tx({ id: 2, accountId: 4, amountCents: 70000, postedDate: '2027-03-03', description: 'ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 2222' })]), [[1, 2]]);
});

test('card payments: learned text does not link a debit naming another 4-digit number', () => {
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 4, debitDesc: 'ONLINE BANKING PAYMENT TO CRD 4444 CONF 1', creditDesc: 'x' }];
  const c = tx({ id: 2, accountId: 4, amountCents: 8000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const mk = (text: string) => tx({ id: 1, accountId: 2, amountCents: -8000, postedDate: '2027-03-02', description: text });
  assert.deepEqual(cpPick([mk('ONLINE BANKING PAYMENT TO CRD 9090 CONF 1'), c], past), []);
  assert.deepEqual(cpPick([mk('ONLINE BANKING PAYMENT TO CRD 4444 CONF 2'), c], past), [[1, 2]]);
  // "#9090", the last four of a longer run, a number glued to letters, and a date: none is this card's, so none links
  for (const [text, was] of [['ONLINE PMT TO CARD #9090', 'ONLINE PMT TO CARD #4444'], ['ONLINE PMT TO CARD 12349090', 'ONLINE PMT TO CARD 12344444'],
    ['ONLINE PMT TO CRD9090', 'ONLINE PMT TO CRD4444'], ['ONLINE PMT TO CARD XXXXXXXX9090', 'ONLINE PMT TO CARD XXXXXXXX4444'], ['ONLINE PMT TO CARD 0301', 'ONLINE PMT TO CARD 4444']])
    assert.deepEqual(cpPick([mk(text), c], [{ ...past[0], debitDesc: was }]), [], text);
  // a number the learned text had too (an ID the issuer always sends) is fine
  assert.deepEqual(cpPick([mk('ACH ISSUER EPAY PPD ID 5550001111'), c], [{ ...past[0], debitDesc: 'ACH ISSUER EPAY PPD ID 5550001111' }]), [[1, 2]]);
  assert.deepEqual(cpPick([mk('ACH ISSUER EPAY PPD ID 5550009090'), c], [{ ...past[0], debitDesc: 'ACH ISSUER EPAY PPD ID 5550001111' }]), []);
});

test('card payments: weak evidence needs the amount to leave no choice, whatever the other rows say', () => {
  const NIM = 'NIMBUS CREDIT CRD EPAY';
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 6, debitDesc: NIM, creditDesc: 'x' }];
  const d = tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: NIM });
  const c6 = tx({ id: 2, accountId: 6, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const other = (o: Partial<MatchTxn>) => tx({ id: 3, accountId: 7, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU', ...o });
  assert.deepEqual(cpPick([d, c6], past), [[1, 2]]);
  // a credit of the amount on another card, or on this card's other account, near the debit: whatever its text
  for (const o of [{ description: 'ONLINE TRANSFER RECEIVED' }, { description: 'ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 9876' },
    { accountId: 8 }, { postedDate: '2027-03-07' }, { postedDate: '2027-02-25' }] as Partial<MatchTxn>[])
    assert.deepEqual(cpPick([d, c6, other(o)], past), [], JSON.stringify(o));
  // one the user unlinked by hand still counts; a linked one, one a day further out, or a cent apart does not
  assert.deepEqual(cpPick([d, c6, other({})], past, new Set([3])), []);
  for (const o of [{ matchStatus: 'matched' }, { postedDate: '2027-03-08' }, { amountCents: 50001 }] as Partial<MatchTxn>[])
    assert.deepEqual(cpPick([d, c6, other(o)], past), [[1, 2]], JSON.stringify(o));
  // a debit of the amount on another bank account near the credit
  assert.deepEqual(cpPick([d, c6, tx({ id: 3, accountId: 3, amountCents: -50000, postedDate: '2027-03-02', description: 'BILLPAY ONLINE' })], past), []);
  // the card naming the bank: any other debit of the amount, the same bank account's too
  const dB = { ...d, description: 'ONLINE PMT' }, cB = { ...c6, description: 'PAYMENT FROM CHK 2222' };
  assert.deepEqual(cpPick([dB, cB]), [[1, 2]]);
  assert.deepEqual(cpPick([dB, cB, tx({ id: 3, accountId: 2, amountCents: -50000, postedDate: '2027-03-01', description: 'TRANSFER TO CARD' })]), []);
  // a debit naming the card: a credit on another card is no rival
  assert.deepEqual(cpPick([{ ...d, description: 'ONLINE PAYMENT TO CRD 6666' }, c6, other({})]), [[1, 2]]);
  assert.deepEqual(cpPick([{ ...d, description: 'NIMBUS GOLD ONLINE PMT' }, c6, other({})]), [[1, 2]]);
  // but a credit on a bank account, or on the same card, still is
  assert.deepEqual(cpPick([{ ...d, description: 'NIMBUS GOLD ONLINE PMT' }, c6, other({ accountId: 3 })]), []);
  assert.deepEqual(cpPick([{ ...d, description: 'NIMBUS GOLD ONLINE PMT' }, c6, other({ accountId: 8 })]), []);
  // a strong and a weak debit for two credits: the weak one could pay either card, so neither links (left to suggestions)
  assert.deepEqual(cpPick([d, tx({ id: 4, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'ONLINE PAYMENT TO CRD 7777' }), c6, other({})], past), []);
  // the strong debit alone with both credits: the other card's credit is no rival
  assert.deepEqual(cpPick([tx({ id: 4, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'ONLINE PAYMENT TO CRD 7777' }), c6, other({})]), [[4, 3]]);
});

test('card payments: the card naming the bank needs a debit that says payment (or transfer, for "ending in") and names no other number', () => {
  const deb = (text: string) => tx({ id: 1, accountId: 2, amountCents: -70000, postedDate: '2027-03-02', description: text });
  const ending = tx({ id: 2, accountId: 4, amountCents: 70000, postedDate: '2027-03-03', description: 'ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 2222' });
  const from = tx({ id: 2, accountId: 6, amountCents: 70000, postedDate: '2027-03-03', description: 'PAYMENT FROM CHK 2222' });
  for (const text of ['COSTCO WHOLESALE', 'ATM WITHDRAWAL', 'CHECK 1043', 'ONLINE TRANSFER TO SAV XXXX9876', 'ZELLE TO J DOE', 'ACME CARD GSBANK PAYMENT'])
    assert.deepEqual(cpPick([deb(text), ending]), [], text);
  for (const text of ['ONLINE PAYMENT', 'ONLINE TRANSFER', 'CREDIT CARD AUTOPAY', 'WEB PMT'])
    assert.deepEqual(cpPick([deb(text), ending]), [[1, 2]], text);
  // a payment to another card, a tax payment, a date: not this card's payment for sure
  for (const text of ['ONLINE PAYMENT TO CRD 9090', 'ONLINE PMT TO CARD #9090', 'IRS DIRECTPAY TAX', 'US TREASURY TAX PMT', 'ONLINE PMT 0302'])
    assert.deepEqual(cpPick([deb(text), from]), [], text);
  // its own account's last four is fine
  assert.deepEqual(cpPick([deb('ONLINE PMT FROM CHK 2222'), from]), [[1, 2]]);
});

test('card payments: a name made only of tier or generic words is no card\'s name', () => {
  const tier = (names: [number, string[]][], text: string, cardNames = new Map<number, string>()) => cardPaymentPicks(
    [tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: text }), tx({ id: 2, accountId: 6, amountCents: 50000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' })],
    cpAccounts, [], new Set(), new Map(names), cardNames).map(p => [p.aId, p.bId]);
  assert.deepEqual(tier([[6, ['Nimbus Gold', 'Gold Card']], [7, ['Orbit Platinum']]], 'GOLD STAR PLUMBING PMT'), []);
  assert.deepEqual(tier([[6, ['Gold Card']], [7, ['Platinum Card']]], 'GOLD STAR PLUMBING PMT'), []);
  assert.deepEqual(tier([[6, ['QZB Travel Rewards', 'Travel Rewards']], [7, ['QZB Premier']]], 'TRAVEL AGENCY ONLINE PAYMENT'), []);
  assert.deepEqual(tier([[6, ['Sapphire Preferred', 'Preferred Card']], [7, ['Nimbus Platinum']]], 'PREFERRED HOME SERVICES PAYMENT'), []);
  assert.deepEqual(tier([[6, ['QZB Cash Rewards']], [7, ['Nimbus Platinum']]], 'QUICK CASH PAYMENT'), []);
  assert.deepEqual(tier([[6, ['Nimbus Gold']], [7, ['Nimbus Platinum']]], 'GOLD STAR PLUMBING PMT', new Map([[16, 'Gold Card'], [17, 'Platinum Card']])), []);
  // the full name, with a word that is not a tier, still links
  assert.deepEqual(tier([[6, ['Sapphire Preferred', 'Preferred Card']], [7, ['Nimbus Platinum']]], 'SAPPHIRE PREFERRED ONLINE PAYMENT'), [[1, 2]]);
});

test('card payments: the card naming the bank vouches only for a debit with nothing in it but payment words, numbers and ids', () => {
  const cZ = tx({ id: 2, accountId: 4, amountCents: 50000, postedDate: '2027-03-02', description: 'PAYMENT FROM CHK 2222' });
  const deb = (text: string, o: Partial<MatchTxn> = {}) => tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: text, ...o });
  // a debit naming another card, another tier of the same issuer, a card with no account here, a payee or a merchant: never
  assert.deepEqual(cpPick([deb('ORBIT NOVA ONLINE PMT'), cZ]), []);
  assert.deepEqual(cpPick([deb('QUASAR ONLINE PMT'), cZ], [], new Set(), new Map([[18, 'Quasar']])), []);
  assert.deepEqual(cpPick([deb('QUASAR ONLINE PMT'), cZ]), []);
  assert.deepEqual(cpPick([deb('NIMBUS PLATINUM ONLINE PMT'), { ...cZ, accountId: 6 }]), []);
  for (const text of ['PGE WEB AUTOPAY', 'CA DMV ONLINE PAYMENT', 'AMAZON PAYMENTS', 'RENT PAYMENT', 'ACME UTILITY PAYMENT', 'ONLINE PMT TO J DOE'])
    assert.deepEqual(cpPick([deb(text), cZ]), [], text);
  // a generic one links
  for (const text of ['ONLINE PAYMENT', 'E-PAYMENT', 'MOBILE PMT THANK YOU', 'ONLINE BANKING PAYMENT TO CRD XXXX', 'ONLINEPAYMENT', 'CREDIT CARD AUTOPAY'])
    assert.deepEqual(cpPick([deb(text), cZ]), [[1, 2]], text);
  // the real payment beside the one naming another card: it links, and the other is no rival
  assert.deepEqual(cpPick([deb('ORBIT NOVA ONLINE PMT'), cZ, deb('DISCOVER EPAYMENT', { id: 3, postedDate: '2027-03-03' })]), [[3, 2]]);
  // a debit paying the card and a bank reversal of it on the bank's side: still links
  const rev = tx({ id: 5, accountId: 2, amountCents: 50000, postedDate: '2027-03-04', description: 'RETURNED ITEM ONLINE PAYMENT' });
  assert.deepEqual(cpPick([deb('ONLINE PAYMENT'), cZ, rev]), [[1, 2]]);
  // a split payment (300 + 200 for a 500 credit) is not this step's, and a named bill of the full amount does not take the credit
  const split = [deb('ONLINE PAYMENT', { id: 6, amountCents: -30000 }), deb('ONLINE PAYMENT', { id: 7, amountCents: -20000 })];
  assert.deepEqual(cpPick([...split, cZ, deb('RENT PAYMENT', { id: 8, postedDate: '2027-03-05' })]), []);
  // the card's text naming the bank must be that account's number alone: not the card's own too, not beside another account's
  const shared: MatchAccount[] = [...cpAccounts.filter(a => a.id !== 4), { id: 4, last4: '2222', creditCardId: 14 }];
  assert.deepEqual(cardPaymentPicks([deb('ONLINE PAYMENT'), cZ], shared, [], new Set(), cpNames).map(p => [p.aId, p.bId]), []);
  assert.deepEqual(cpPick([deb('ONLINE PAYMENT'), { ...cZ, description: 'PAYMENT FROM CHK 2222 OR 3333' }]), []);
  assert.deepEqual(cpPick([deb('ONLINE PAYMENT'), { ...cZ, description: 'PAYMENT FROM 800-222-2222' }]), []);
});

test('card payments: learned text has rivals on every bank account, its own included', () => {
  // the user linked "ACH BIGCO EPAY" from bank 2 to the card before; this time the real payment is another debit
  for (const [card, realText] of [[4, 'DISCOVERBANK CRCARDPMT'], [5, 'SYNCHRONY BANK PAYMENT']] as const) {
    const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: card, debitDesc: 'ACH BIGCO EPAY', creditDesc: 'PAYMENT THANK YOU' }];
    const fake = tx({ id: 1, accountId: 2, amountCents: -15000, postedDate: '2027-03-04', description: 'ACH BIGCO EPAY' });
    const real = tx({ id: 2, accountId: 2, amountCents: -15000, postedDate: '2027-03-02', description: realText });
    const c = tx({ id: 3, accountId: card, amountCents: 15000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
    assert.deepEqual(cpPick([fake, real, c], past), [], realText);
    assert.deepEqual(cpPick([fake, { ...real, accountId: 3 }, c], past), [], `${realText} on bank 3`);
    assert.deepEqual(cpPick([fake, c], past), [[1, 3]], `${realText} absent`);
  }
});

test('card payments: a card name counts only with nothing but payment words, numbers or ids beside it, and still has rivals', () => {
  const real = tx({ id: 2, accountId: 2, amountCents: -12000, postedDate: '2027-03-02', description: 'ONLINE PAYMENT' });
  const c = tx({ id: 3, accountId: 4, amountCents: 12000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const named = (cardNames: string[], text: string, rows: MatchTxn[]) => {
    const nm = new Map(cpNames); nm.set(4, cardNames);
    const d = tx({ id: 1, accountId: 2, amountCents: -12000, postedDate: '2027-03-02', description: text });
    return cardPaymentPicks([d, ...rows, c], cpAccounts, [], new Set(), nm).map(p => [p.aId, p.bId]);
  };
  // a name of one word that is no issuer ("Southwest", "Verizon Visa") counts only with the card's last four (below)
  for (const [ns, text] of [[['Southwest', 'Southwest Rapid Rewards'], 'SOUTHWEST GAS PAYMENT'], [['Verizon Visa', ''], 'VERIZON WIRELESS PAYMENTS'],
    [['Southwest', ''], 'SOUTHWEST ONLINE PMT'], [['Verizon Visa', ''], 'VERIZON VISA PAYMENT'], [['Freedom', ''], 'FREEDOM MOBILE PAYMENT'],
    [['Delta', 'Delta SkyMiles Gold'], 'DELTA DENTAL OF CA PAYMENT'], [['Capital One', 'Capital One Venture'], 'CAPITAL ONE AUTO PMT'],
    [['Capital One', ''], 'CAPITAL ONE LOAN PMT'], [['Delta', ''], 'DELTA MORTGAGE PAYMENT'], [['Southwest', ''], 'SOUTHWEST INSURANCE PAYMENT'],
    [['Delta', ''], 'BILL PAY TO DELTA PLUMBING']] as [string[], string][]) {
    assert.deepEqual(named(ns, text, [real]), [], text);
    assert.deepEqual(named(ns, text, []), [], `${text}, alone`);
  }
  for (const [ns, text] of [[['Southwest', ''], 'SOUTHWEST ONLINE PMT 4444'], [['Capital One', 'Capital One Venture'], 'CAPITAL ONE ONLINE PMT'],
    [['Verizon Visa', ''], 'VERIZON VISA PAYMENT 4444'], [['Delta', 'Delta SkyMiles Gold'], 'DELTA SKYMILES EPAYMENT REF 12345678'],
    [['Chase', 'Freedom'], 'CHASE FREEDOM MOBILE PAYMENT'], [['Freedom', ''], 'FREEDOM MOBILE PAYMENT 4444']] as [string[], string][]) {
    assert.deepEqual(named(ns, text, []), [[1, 3]], text);
    // the strong name does not skip the rival check: a generic payment of the amount near the credit leaves a choice
    assert.deepEqual(named(ns, text, [real]), [], `${text}, with a rival`);
  }
});

test('card payments: a last four counts only standalone, not the debit account\'s own, and only when one card has it', () => {
  const c = tx({ id: 2, accountId: 4, amountCents: 30000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const deb = (text: string) => tx({ id: 1, accountId: 2, amountCents: -30000, postedDate: '2027-03-02', description: text });
  const pick = (t: MatchTxn[], acc = cpAccounts, cardLastFours = new Map<number, Set<string>>()) =>
    cardPaymentPicks(t, acc, [], new Set(), cpNames, new Map(), { cardLastFours }).map(p => [p.aId, p.bId]);
  // the end of a phone number, a dashed, dotted or spaced group of numbers
  for (const text of ['ACME UTILITY PAYMENT 800-555-4444', 'ONLINE PAYMENT 800 555 4444', 'ONLINE PAYMENT 800.555.4444', 'CARD PMT 4444 5678',
    'CARD PMT 1234-4444', 'ONLINE PMT REF 991 4444'])
    assert.deepEqual(pick([deb(text), c]), [], text);
  // standalone, it names the card
  for (const text of ['CARD PMT 4444', 'ONLINE PAYMENT TO CRD XXXX4444', 'PAYMENT TO CARD ...4444', 'ONLINE PMT (4444)', 'CARD PMT 4444 CONF 88123456'])
    assert.deepEqual(pick([deb(text), c]), [[1, 2]], text);
  // the debit account's own number is never the card's, even when a card has it too
  const own: MatchAccount[] = [...cpAccounts, { id: 9, last4: '2222', creditCardId: 19 }];
  const c9 = { ...c, accountId: 9 };
  for (const text of ['ONLINE TRANSFER FROM CHK 2222 CONF 88123456', 'BILL PAYMENT FROM CHK 2222 TO CITY WATER', 'CARD PMT 2222'])
    assert.deepEqual(pick([deb(text), c9], own), [], text);
  // bill-pay text naming a payee is not the card's, even with the card's number
  assert.deepEqual(pick([deb('BILL PAYMENT TO CITY WATER 4444'), c]), []);
  // two cards with one last four: neither
  const twin: MatchAccount[] = [...cpAccounts, { id: 9, last4: '4444', creditCardId: 19 }];
  assert.deepEqual(pick([deb('CARD PMT 4444'), c9], twin), []);
  assert.deepEqual(pick([deb('CARD PMT 4444'), c9, { ...c, id: 3 }], twin), []);
  // another card's other number (a reissued card), with no account here: neither; and a number no one has blocks the name
  assert.deepEqual(pick([deb('CARD PMT 4444'), c], cpAccounts, new Map([[19, new Set(['4444'])]])), []);
  assert.deepEqual(pick([deb('DISCOVER EPAYMENT TO CARD 9090'), c]), []);
  assert.deepEqual(pick([deb('DISCOVER EPAYMENT'), c]), [[1, 2]]);
  // the card's own other number names it
  assert.deepEqual(pick([deb('CARD PMT 4321'), c], cpAccounts, new Map([[14, new Set(['4444', '4321'])]])), [[1, 2]]);
});

test('card payments: a fee, reversal, refund, interest or cash back credit is no payment', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -4000, postedDate: '2027-03-02', description: 'DISCOVER EPAYMENT' });
  const c = tx({ id: 2, accountId: 4, amountCents: 4000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  assert.deepEqual(cpPick([d, c]), [[1, 2]]);
  for (const text of ['LATE PAYMENT FEE REVERSAL', 'PAYMENT REVERSAL', 'PAYMENT REFUND', 'INTEREST CHARGE PAYMENT CREDIT', 'CREDIT ADJ PAYMENT', 'CASHBACK PAYMENT'])
    assert.deepEqual(cpPick([d, { ...c, description: text }]), [], text);
});

test('card payments: a card credit naming any account but the debit\'s own, tracked or not, never links, whatever the evidence', () => {
  // bank 2222, card 4444; 9876 is an account the user never added, 3333 one they did
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 4, debitDesc: 'ACH BIGCO EPAY', creditDesc: 'x' }];
  const deb = (text: string) => tx({ id: 1, accountId: 2, amountCents: -30000, postedDate: '2027-03-02', description: text });
  const cr = (text: string) => tx({ id: 2, accountId: 4, amountCents: 30000, postedDate: '2027-03-03', description: text });
  // the card's name ('card'), its last four ('card'), learned text ('learned'), a generic debit ('bank')
  for (const debit of ['DISCOVER EPAYMENT', 'CARD PMT 4444', 'ACH BIGCO EPAY', 'ONLINE PAYMENT'])
    for (const credit of ['PAYMENT FROM ACCOUNT ENDING IN 9876', 'PAYMENT FROM CHK 9876', 'ONLINE PAYMENT FROM XXXX9876', 'PAYMENT FROM CHK 3333',
      'PAYMENT FROM CHK 2222 AND 9876', 'PAYMENT REF 12349876', 'ACH DEPOSIT INTERNET TRANSFER FROM ACCOUNT ENDING IN 9876', 'PAYMENT 0303'])
      assert.deepEqual(cpPick([deb(debit), cr(credit)], past), [], `${debit} / ${credit}`);
  // the debit's own account's number, or the card's own, is fine
  for (const debit of ['DISCOVER EPAYMENT', 'CARD PMT 4444', 'ACH BIGCO EPAY'])
    for (const credit of ['PAYMENT FROM CHK 2222', 'ONLINE PAYMENT FROM XXXX2222', 'PAYMENT TO CARD 4444', 'PAYMENT THANK YOU'])
      assert.deepEqual(cpPick([deb(debit), cr(credit)], past), [[1, 2]], `${debit} / ${credit}`);
  // a number the debit's account shares with another account is no one's
  const shared: MatchAccount[] = [...cpAccounts, { id: 9, last4: '2222', creditCardId: null }];
  assert.deepEqual(cardPaymentPicks([deb('CARD PMT 4444'), cr('PAYMENT FROM CHK 2222')], shared, [], new Set(), cpNames).map(p => [p.aId, p.bId]), []);
});

test('card payments: anything left in the debit is a payee, in any script or form, and the card naming the bank does not vouch for it', () => {
  const cZ = tx({ id: 2, accountId: 4, amountCents: 50000, postedDate: '2027-03-02', description: 'PAYMENT FROM CHK 2222' });
  const c = { ...cZ, description: 'PAYMENT THANK YOU' };
  const deb = (text: string) => tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: text });
  for (const text of ['ONLINE PMT TO J S', 'ONLINE PAYMENT TO A B', 'ONLINE PAYMENT TO 株式会社', 'TO ÉÉÉ ÑÑ', 'ONLINE PAYMENT TO ÉÉÉ ÑÑ', 'ATT01 PAYMENT',
    'PAYMENT TO JD99', 'ADT123 AUTOPAY', 'ONLINE PMT TO ABC123', 'ONLINE PAYMENT TO NO ONE', 'ONLINE PAYMENT TO', 'PAYMENT FOR ONLINE', 'ONLINE PAYMENT Ö',
    'PAYMENT 2ND', 'ONLINE TRANSFER TO SAV', 'PAYMENT ONE', 'NO PAYMENT']) {
    assert.deepEqual(cpPick([deb(text), cZ]), [], text);
    // nor with the card's last four or name beside it
    assert.deepEqual(cpPick([deb(`CARD PMT 4444 ${text}`), c]), [], `CARD PMT 4444 ${text}`);
    assert.deepEqual(cpPick([deb(`DISCOVER ${text}`), c]), [], `DISCOVER ${text}`);
  }
  // account words, masks, numbers and "one time" are no payee
  for (const text of ['ONE TIME PAYMENT', 'E PAYMENT TO YOUR CARD', 'ONLINE PAYMENT TO THE CARD', 'PAYMENT FOR ACCT XXXX'])
    assert.deepEqual(cpPick([deb(text), cZ]), [[1, 2]], text);
  for (const text of ['ONLINE PAYMENT TO CRD XXXX4444', 'ONLINE PMT TO CARD ENDING 4444', 'DISCOVER E-PAYMENT TO CARD', 'PAYMENT TO DISCOVER'])
    assert.deepEqual(cpPick([deb(text), c]), [[1, 2]], text);
});

test('card payments: a reference number is not a last four', () => {
  const c = tx({ id: 2, accountId: 4, amountCents: 30000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const deb = (text: string) => tx({ id: 1, accountId: 2, amountCents: -30000, postedDate: '2027-03-02', description: text });
  for (const text of ['ONLINE PMT REF 4444', 'PAYMENT CONF: 4444', 'PMT ID 4444', 'PAYMENT NO. 4444', 'PAYMENT NUMBER 4444', 'ONLINE PMT # 4444',
    'PMT TRACE 4444', 'PAYMENT AUTH 4444', 'PMT CONFIRMATION 4444', 'ONLINE PMT REF: 4444', 'PAYMENT CONF# 4444', 'PMT TXN 4444'])
    assert.deepEqual(cpPick([deb(text), c]), [], text);
  // the card's number beside a reference still names it
  for (const text of ['CARD PMT 4444', 'ONLINE PMT TO CRD 4444 REF 12345678', 'CARD PMT 4444 CONF 88123456'])
    assert.deepEqual(cpPick([deb(text), c]), [[1, 2]], text);
  // between two bank accounts too
  const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01', description: 'ONLINE TRANSFER CONF: 3333' });
  const cb = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02', description: 'DEPOSIT' });
  for (const text of ['ONLINE TRANSFER CONF: 3333', 'TRANSFER REF 3333', 'TRANSFER ID 3333'])
    assert.equal(transferAutoPicks(uniqueTransferPairs([{ ...d, description: text }, cb], cpAccounts), [{ ...d, description: text }, cb], cpAccounts, [], new Set()).length, 0, text);
  assert.equal(transferAutoPicks(uniqueTransferPairs([{ ...d, description: 'TRANSFER TO CHK 3333' }, cb], cpAccounts), [{ ...d, description: 'TRANSFER TO CHK 3333' }, cb], cpAccounts, [], new Set()).length, 1);
});

test('card payments: pending rows are rivals, though never linked', () => {
  const d = tx({ id: 1, accountId: 2, amountCents: -20000, postedDate: '2027-03-02', description: 'DISCOVER EPAYMENT' });
  const c = tx({ id: 2, accountId: 4, amountCents: 20000, postedDate: '2027-03-03', description: 'PAYMENT THANK YOU' });
  const pick = (rows: MatchTxn[], pending: MatchTxn[], history: PastTransfer[] = []) =>
    cardPaymentPicks(rows, cpAccounts, history, new Set(), cpNames, new Map(), { pending }).map(p => [p.aId, p.bId]);
  assert.deepEqual(pick([d, c], []), [[1, 2]]);
  const p = (o: Partial<MatchTxn>) => tx({ id: 3, accountId: 2, amountCents: -20000, postedDate: '2027-03-03', description: 'ONLINE PAYMENT', ...o });
  // another payment of the amount still pending: a debit on any bank account, a credit on this card or on a bank account
  for (const o of [{}, { accountId: 3 }, { accountId: 4, amountCents: 20000, description: 'PAYMENT THANK YOU' }, { accountId: 3, amountCents: 20000, description: 'DEPOSIT' }] as Partial<MatchTxn>[])
    assert.deepEqual(pick([d, c], [p(o)]), [], JSON.stringify(o));
  // a debit naming another card, a credit on another card (the debit names this one), another amount, out of the window: no rival
  for (const o of [{ description: 'ORBIT NOVA ONLINE PMT' }, { accountId: 5, amountCents: 20000, description: 'PAYMENT THANK YOU' }, { amountCents: -20001 }, { postedDate: '2027-03-09' }] as Partial<MatchTxn>[])
    assert.deepEqual(pick([d, c], [p(o)]), [[1, 2]], JSON.stringify(o));
  // weak evidence the same
  const past: PastTransfer[] = [{ debitAccountId: 2, creditAccountId: 4, debitDesc: 'ACH BIGCO EPAY', creditDesc: 'x' }];
  const w = { ...d, description: 'ACH BIGCO EPAY' };
  assert.deepEqual(pick([w, c], [], past), [[1, 2]]);
  assert.deepEqual(pick([w, c], [p({})], past), []);
  // a pending row is never linked itself
  assert.deepEqual(pick([c], [d]), []);
});

test('card payments: two cards paid the same day from one bank, as the rows arrive', () => {
  const dZ = tx({ id: 1, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'ONLINE PAYMENT' });
  const dO = tx({ id: 2, accountId: 2, amountCents: -50000, postedDate: '2027-03-02', description: 'ORBIT NOVA ONLINE PMT' });
  const cZ = tx({ id: 3, accountId: 4, amountCents: 50000, postedDate: '2027-03-02', description: 'PAYMENT FROM CHK 2222' });
  const cO = tx({ id: 4, accountId: 5, amountCents: 50000, postedDate: '2027-03-04', description: 'PAYMENT THANK YOU' });
  // Orbit's credit not in yet: the debit naming Orbit is not Discover's, so the generic one is
  assert.deepEqual(cpPick([dZ, dO, cZ]), [[1, 3]]);
  // all four in: the generic debit could be Orbit's as well, so nothing links (left to suggestions)
  assert.deepEqual(cpPick([dZ, dO, cZ, cO]), []);
  // a debit naming one card never takes another card's credit, before or after the right pair links, nor after an undo
  const d1 = tx({ id: 5, accountId: 2, amountCents: -60000, postedDate: '2027-03-02', description: 'DISCOVER EPAYMENT' });
  const c4 = tx({ id: 6, accountId: 4, amountCents: 60000, postedDate: '2027-03-02', description: 'PAYMENT THANK YOU' });
  const d2 = tx({ id: 7, accountId: 2, amountCents: -60000, postedDate: '2027-03-02', description: 'ORBIT NOVA ONLINE PMT' });
  const c6 = tx({ id: 8, accountId: 6, amountCents: 60000, postedDate: '2027-03-03', description: 'PAYMENT FROM CHK 2222' });
  assert.deepEqual(cpPick([d1, c4, d2, c6]), [[5, 6]]);
  assert.deepEqual(cpPick([{ ...d1, matchStatus: 'matched' }, { ...c4, matchStatus: 'matched' }, d2, c6]), []);
  assert.deepEqual(cpPick([d2, c6]), []);
  // a pair the user unlinked stays unlinked; a linked row never links again
  assert.deepEqual(cpPick([d1, c4], [], new Set([5, 6])), []);
  assert.deepEqual(cpPick([{ ...d1, matchStatus: 'matched' }, c4]), []);
  assert.deepEqual(cpPick([d1, { ...c4, matchStatus: 'matched' }]), []);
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
