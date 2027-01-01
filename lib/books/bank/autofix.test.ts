// Pure tests for the auto-fixes in autofix.ts and the match.ts pieces they use. Made-up data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedSwap, nearNumberPick, rewardsAutoPick, transferAutoPicks, cardPaymentPicks, cardStepOpen, cardStepRivals, saysPayment, precedentPlan, normDesc, type SwapInput, type PrecedentRow, type PastTransfer, type RivalRow } from './autofix.ts';
import { postedCopies } from './dedupe.ts';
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
  assert.ok(rewardsAutoPick(cb(1), 'MANUAL REWARDS REDEMPTION', false));
  assert.equal(rewardsAutoPick(cb(2), 'MANUAL REWARDS REDEMPTION', true), null);
  assert.equal(rewardsAutoPick(cb(1), 'ACME CREDIT', true), null);
  const part = cb(1) as Extract<Suggestion, { kind: 'cashback' }>;
  part.options[0].partial = true;
  assert.equal(rewardsAutoPick(part, 'MANUAL REWARDS REDEMPTION', true), null); // a guess by order date: left for review
  part.options[0].byCharge = true;
  assert.equal(rewardsAutoPick(part, 'MANUAL REWARDS REDEMPTION', false), null); // a late charge may still explain it
  assert.ok(rewardsAutoPick(part, 'MANUAL REWARDS REDEMPTION', true));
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
const cpPick = (txns: MatchTxn[], history: PastTransfer[] = [], noRule = new Set<number>()) =>
  cardPaymentPicks(txns, cpAccounts, history, noRule, cpNames).map(p => [p.aId, p.bId]);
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

test('card payments: a hand link teaches the payee, for every bank account and whatever else the text says', () => {
  const past = taught('ACH: BANK OF ORBITLAND', 5, 1);
  const c = 'ONLINE/MOBILE PAYMENT CONF#x999zz9zz';
  assert.deepEqual(cpPick(cpPair('BANK OF ORBITLAND PAYMENT ~ Tran: ACHDW', c, { dAcct: 3, cAcct: 5 }), past), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('BANK OF ORBITLAND PAYMENT', c, { cAcct: 5 })), []); // never taught
  assert.deepEqual(cpPick(cpPair('BANK OF ORBITLAND PAYMENT', c, { cAcct: 4 }), past), []); // known, but for another card
  assert.deepEqual(cpPick(cpPair('ORBITLAND', c, { cAcct: 5 }), taught('ACH: BANK OF ORBITLAND', 5, 1, { byHand: false })), []); // the tracker's own links teach nothing
  assert.deepEqual(cpPick(cpPair('ZORPCO PAYMENT ~ Tran: ACHDW', c, { cAcct: 5 }), taught('ORBITLAND PAYMENT ~ Tran: ACHDW', 5, 1)), []); // a reference is not a payee
});
test('card payments: the card\'s own name or last four is enough; a bare "bank" or "visa" is not', () => {
  assert.deepEqual(cpPick(cpPair('DISCOVER E-PAYMENT 8899', 'PAYMENT THANK YOU')), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('CARD PMT 4444', 'PAYMENT THANK YOU')), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('DISCOVER PAYMENT 5555', 'PAYMENT THANK YOU')), []); // another card's number
  assert.deepEqual(cpPick(cpPair('ZORP BANK VISA PAYMENT', 'PAYMENT THANK YOU'), taught('QUUX BANK VISA', 4, 1)), []);
});
test('card payments: one payee for several cards goes by the card with the matching credit; every known word must agree', () => {
  const past = [...taught('NIMBUS EPAYMENT', 6, 1), ...taught('NIMBUS EPAYMENT', 7, 1)];
  assert.deepEqual(cpPick(cpPair('NIMBUS EPAYMENT', 'PAYMENT THANK YOU', { cAcct: 7 }), past), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('NIMBUS GOLD EPAYMENT', 'PAYMENT THANK YOU', { cAcct: 7 }), past), []);
});
test('card payments: the credit must be a payment, and wallets, people, loans and taxes never pay a card', () => {
  for (const c of ['DISCOVER STORE REFUND', 'ACME 12', 'LATE PAYMENT FEE REVERSAL', 'CASHBACK REWARDS PAYMENT']) assert.deepEqual(cpPick(cpPair('DISCOVER PAYMENT', c)), [], c);
  for (const d of ['ZELLE TO DISCOVER', 'DISCOVER LOAN PMT', 'DISCOVER TAX PYMT']) assert.deepEqual(cpPick(cpPair(d, 'PAYMENT THANK YOU')), [], d);
});
test('card payments: text with no payee counts on its own account, and only while it never went elsewhere', () => {
  const pair = cpPair('Check Payment | 1234', 'PAYMENT THANK YOU'), past = taught('Check Payment | 9988', 4, 1);
  assert.deepEqual(cpPick(pair, past), [[1, 2]]);
  assert.deepEqual(cpPick(cpPair('Check Payment | 1234', 'PAYMENT THANK YOU', { dAcct: 3 }), past), []);
  assert.deepEqual(cpPick(pair, [...past, { debitAccountId: 2, creditAccountId: null, debitDesc: 'Check Payment', creditDesc: '', kind: 'personal' }]), []);
});
test('card payments: same amount and days; two fits for either row, a pending one too, stay a suggestion; an undone pair stays undone', () => {
  const pair = cpPair('DISCOVER PAYMENT', 'PAYMENT THANK YOU'), [d, c] = pair;
  const more = (row: MatchTxn, id: number, o: Partial<MatchTxn> = {}) => ({ ...row, id, ...o });
  assert.deepEqual(cpPick([d, more(c, 2, { amountCents: 30001 })]), []);
  assert.deepEqual(cpPick([d, more(c, 2, { postedDate: '2027-03-12' })]), []);
  assert.deepEqual(cpPick([...pair, more(d, 3)]), []);
  assert.deepEqual(cpPick([...pair, more(d, 3, { postedDate: '2027-02-28' })]), [[1, 2]]); // the bank side follows the card side: this one paid an earlier credit
  assert.deepEqual(cpPick([...pair, more(c, 3)]), []);
  assert.deepEqual(cpPick([...pair, more(d, 3, { description: 'ZORP RENT' })]), [[1, 2]]); // the same amount to someone else is no rival
  assert.deepEqual(cpPick(pair, [], new Set([1])), []);
  assert.deepEqual(cardPaymentPicks(pair, cpAccounts, [], new Set(), cpNames, [more(d, 3)]), []);
  assert.deepEqual(cardPaymentPicks([d], cpAccounts, [], new Set(), cpNames, [c]), []); // a pending row is never linked
});

test('transfers: round 10: an earlier link of the debit text to anywhere else refuses the bank-to-bank auto link', () => {
  const mk = (dd: string, cd = 'DEPOSIT 7') => {
    const d = tx({ id: 1, accountId: 2, amountCents: -5000, postedDate: '2027-02-01', description: dd }), c = tx({ id: 2, accountId: 3, amountCents: 5000, postedDate: '2027-02-02', description: cd });
    return { txns: [d, c], pairs: uniqueTransferPairs([d, c], accounts) };
  };
  const go = (m: ReturnType<typeof mk>, h: PastTransfer[]) => transferAutoPicks(m.pairs, m.txns, accounts, h, new Set()).length;
  const learned = (debitDesc: string, to: number | null, o: Partial<PastTransfer> = {}): PastTransfer => ({ debitAccountId: 2, creditAccountId: to, debitDesc, creditDesc: 'other', byHand: true, ...o });
  const m = mk('ONLINE XFER 91');
  assert.equal(go(m, [learned('ONLINE XFER 12', 3)]), 1, 'control');
  assert.equal(go(m, [learned('ONLINE XFER 12', 3), learned('ONLINE XFER 77', 3, { byHand: false })]), 1, 'a rule link to the same account');
  for (const more of [learned('ONLINE XFER 55', null, { kind: 'personal' }), learned('ONLINE XFER 3', 1, { kind: 'card_payment' }), learned('ONLINE XFER', 1),
    learned('ONLINE XFER 8', 4, { debitAccountId: 9 }), learned('ONLINE XFER', null, { kind: 'cost', byHand: false }), learned('ONLINE XFER 12', 3, { kind: 'personal' })])
    assert.equal(go(m, [learned('ONLINE XFER 12', 3), more]), 0, JSON.stringify(more));
  // naming the account: only the exact text's other links refuse
  const named = mk('TRANSFER TO 3333', 'DEPOSIT');
  assert.equal(go(named, []), 1);
  assert.equal(go(named, [learned('TRANSFER TO 3333', 3)]), 1);
  assert.equal(go(named, [learned('TRANSFER TO 4444', null, { kind: 'personal' })]), 1);
  for (const more of [learned('TRANSFER TO 3333', null, { kind: 'personal' }), learned('transfer to  3333', 1, { kind: 'card_payment' }), learned('TRANSFER TO 3333', 9, { debitAccountId: 9 })])
    assert.equal(go(named, [more]), 0, JSON.stringify(more));
  // the last four is read after NFKC; another script's digits name nothing
  assert.equal(go(mk('TRANSFER TO ３３３３', 'DEPOSIT'), []), 1);
  assert.equal(go(mk('TRANSFER TO 33\u200b33', 'DEPOSIT'), []), 1);
  assert.equal(go(mk('TRANSFER TO ٣٣٣٣', 'DEPOSIT'), []), 0);
  // on the history path too: a digit outside 0-9 on either row refuses; texts are read after NFKC and format characters
  assert.equal(go(mk('ONLINE XFER ٩١'), [learned('ONLINE XFER 12', 3)]), 0);
  assert.equal(go(mk('ONLINE XFER 91', 'DEPOSIT ٧'), [learned('ONLINE XFER 12', 3)]), 0);
  assert.equal(go(mk('ＯＮＬＩＮＥ XFER 91'), [learned('ONLINE XFER 12', 3)]), 1);
});

test('card payments: round 10: the card step links only rows still open there (cardStepOpen)', () => {
  const p = { aId: 1, bId: 2, days: 1 }, none = new Set<number>();
  assert.equal(cardStepOpen(p, none, new Map(), none), true);
  assert.equal(cardStepOpen(p, none, new Map([[1, { kind: 'transfer' }], [2, { kind: 'transfer' }]]), none), true);
  for (const kind of ['order', 'refund', 'pair', 'cashback', 'card_payment', 'personal_like', 'split', 'deposit']) {
    assert.equal(cardStepOpen(p, none, new Map([[1, { kind }]]), none), false, `debit ${kind}`);
    assert.equal(cardStepOpen(p, none, new Map([[2, { kind }], [1, { kind: 'transfer' }]]), none), false, `credit ${kind}`);
  }
  for (const id of [1, 2]) {
    assert.equal(cardStepOpen(p, new Set([id]), new Map(), none), false, `ruled ${id}`);
    assert.equal(cardStepOpen(p, none, new Map(), new Set([id])), false, `card side ${id}`);
  }
});

test('card payments: round 10: rivals the card step counts (cardStepRivals): only an exact copy is not one (R9-D6)', () => {
  const r = (id: number, o: Partial<RivalRow> = {}): RivalRow => ({ id, accountId: 2, postedDate: '2027-03-02', amountCents: -30000, description: 'ONLINE PMTS', matchStatus: 'unmatched', pending: false, ...o });
  const ids = (rows: RivalRow[], linked: RivalRow[] = []) => cardStepRivals(rows, linked, new Set([1])).map(t => t.id).sort((a, b) => a - b);
  // a pending row of the same account, amount and exact text (digits kept, format characters dropped) is the posted row's copy
  assert.deepEqual(ids([r(1), r(2, { pending: true, postedDate: '2027-03-01' })]), []);
  assert.deepEqual(ids([r(1), r(2, { pending: true, description: 'online  pmts\u200b' })]), []);
  // R9-D6: anything near is a rival: other text, other digits, another account, another amount, two pending rows for one posted
  for (const o of [{ description: 'ONLINE PMTS TO 5555' }, { description: 'ONLINE PMTS 2' }, { description: 'ONLINEPMTS' }, { accountId: 3 }, { amountCents: -30001 }, { postedDate: '2027-03-20' }])
    assert.deepEqual(ids([r(1), r(2, { pending: true, ...o })]), [2], JSON.stringify(o));
  assert.deepEqual(ids([r(1), r(2, { pending: true }), r(3, { pending: true })]), [3]);
  // posted rows kept out of matching are rivals, unless one is the exact copy of a linked pending row
  const lp = r(4, { pending: true, postedDate: '2027-03-01', matchStatus: 'matched' });
  assert.deepEqual(ids([r(1), r(3, { description: 'ONLINE PMTS TO 5555' })]), [3]);
  assert.deepEqual(ids([r(1), r(3, { description: 'ONLINE PMTS TO 5555' })], [lp]), [3]);
  assert.deepEqual(ids([r(1), r(3)], [lp]), []);
  assert.deepEqual(ids([r(1), r(3), r(5)], [lp]), [5]);
  // a pending row whose posted copy is the linked pending row's copy is another payment
  assert.deepEqual(ids([r(1, { description: 'X' }), r(3), r(6, { pending: true })], [lp]), [6]);
  // the open row is never taken as anyone's copy here: it is counted as itself
  assert.deepEqual(ids([r(1)], [lp]), []);
  // postedCopies keeps its fuzzy merchant match unless told otherwise
  const c = (id: number, description: string) => ({ id, accountId: 2, postedDate: '2027-03-02', amountCents: -30000, description });
  assert.equal(postedCopies([c(1, 'ONLINE PMTS')], [c(2, 'ONLINE PMTS TO 5555')]).size, 1);
  assert.equal(postedCopies([c(1, 'ONLINE PMTS')], [c(2, 'ONLINE PMTS TO 5555')], (a, b) => a.description === b.description).size, 0);
});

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

test('precedent: round 12: a text naming a number that another account or card owns is never planned', () => {
  const h = [hist(1, 'user'), hist(2, 'user')];
  const other = (accountId: number, d: string) => accountId !== 4 && d.includes('5555');
  assert.deepEqual(precedentPlan([row({ description: 'CAFE LUNA 5555' })], [hist(1, 'user', { description: 'CAFE LUNA 5555' }), hist(2, 'user', { description: 'CAFE LUNA 5555' })], [], other).auto, []);
  assert.deepEqual(precedentPlan([row()], h, [], other).auto, [900]);
});
