// Auto-fixes the matcher makes on its own (service.ts runMatchingInner), whether or not accounting.autoMatch is on. Each is a
// pure decision over plain data; the caller reads the rows, calls these, and writes the links.
//  - namedSwap: a charge names an order an amount-only pick took: swap the two links.
//  - nearNumberPick: a charge names an order number one or two digits off a tracker order.
//  - rewardsAutoPick: a rewards redemption with one answer.
//  - transferAutoPicks: a transfer between two bank accounts that is unique and known.
//  - cardPaymentPicks: a bank debit paying a card, when the pair is certain though the amount alone is not.
//  - precedentPlan: Personal, like rows the user already marked Personal.

import {
  dayDiff, expectedChargeCents, inChargeWindow, orderCovered, orderNumberHit, remainingChargeCents, retailerHit, REWARDS_REDEMPTION,
  TRANSFER_DAYS, transferCandidates, type CardLastFours, type MatchAccount, type MatchOrder, type MatchTxn, type Suggestion, type TransferPair,
} from '../match.ts';
import { nameWords } from './cardPayments.ts';

type Named = Extract<Suggestion, { kind: 'named_order' }>;
export type LinkLite = { kind: string; refId: number; amountCents: number; matchedBy?: string };
const digits = (s: string | null | undefined) => (s ?? '').replace(/\D/g, '');
const cardOf = (accounts: MatchAccount[], id: number) => accounts.find(a => a.id === id)?.creditCardId ?? null;

/** Lowercase, digits removed, every run of non-letters one space: "ACME #4412 NEW YORK" -> "acme new york". */
export function normDesc(s: string): string {
  return s.toLowerCase().replace(/\d+/g, '').replace(/[^a-z]+/g, ' ').trim();
}

// ---- named-order swap ----

export type SwapInput = {
  /** The open row naming order A (not the one it fits), and its named_order suggestion with `linked`. */
  t: MatchTxn; sg: Named;
  /** The rows holding an order_charge link to A, each with all its links; the swap needs exactly one. */
  holders: { row: MatchTxn & { pending: boolean; creditCardId: number | null }; links: LinkLite[] }[];
  orders: MatchOrder[]; noRule: Set<number>;
  /** Orders other open rows are offered: B must not be one of them. */
  offered?: Set<number>;
};
export type Swap = { xId: number; tId: number; aId: number; bId: number };

/**
 * X (the row holding A) was an amount-only pick made automatically (never by a person): posted, one link, a full-amount charge to A, and its description names no
 * order. T names A and has X's amount. B is the one open order that fits X by amount, card and charge window. Then X belongs
 * to B and T to A.
 */
export function namedSwap(i: SwapInput): Swap | null {
  const { t, sg, holders, orders, noRule } = i;
  if (!sg.linked || sg.orderId == null || holders.length !== 1 || noRule.has(t.id) || t.amountCents >= 0) return null;
  const { row: x, links } = holders[0];
  const abs = -x.amountCents;
  if (x.pending || x.amountCents >= 0 || noRule.has(x.id) || x.id === t.id) return null;
  if (links.length !== 1 || links[0].kind !== 'order_charge' || links[0].refId !== sg.orderId || links[0].amountCents !== abs) return null;
  if (!links[0].matchedBy?.startsWith('auto:')) return null; // a link a person (or a rule) made is never moved
  if (-t.amountCents !== abs) return null;
  if (orders.some(o => orderNumberHit(o.orderNumber, x.description))) return null; // X names an order: its pick was not blind
  const fits = orders.filter(o => !o.cancelled && o.id !== sg.orderId && (o.linkedCents ?? 0) === 0 && !orderCovered(o) && expectedChargeCents(o).min === abs
    && (o.cardId == null || o.cardId === x.creditCardId) && inChargeWindow(o, x));
  if (fits.length !== 1 || fits[0].id !== sg.fitOrderId || i.offered?.has(fits[0].id)) return null;
  return { xId: x.id, tId: t.id, aId: sg.orderId, bId: fits[0].id };
}

// ---- near order number ----

/** Digits two numbers share from the start. */
function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * T names a number not in the tracker (sg.orderId null) that differs from B's only in its last two digits (a misread or a
 * truncated descriptor), B being the order its amount fit. Returns B's id when it is the same shop and card, an exact open
 * amount in the charge window, and no other open row is offered or fits B. `txns` are the open rows, `sug` their suggestions.
 */
export function nearNumberPick(i: { t: MatchTxn; sg: Named; orders: MatchOrder[]; accounts: MatchAccount[]; noRule: Set<number>; txns: MatchTxn[]; sug: Map<number, Suggestion> }): number | null {
  const { t, sg, accounts } = i;
  if (sg.orderId != null || t.amountCents >= 0 || i.noRule.has(t.id)) return null;
  const b = i.orders.find(o => o.id === sg.fitOrderId);
  if (!b || b.cancelled || (b.linkedCents ?? 0) !== 0 || orderCovered(b)) return null;
  const bn = digits(b.orderNumber), n = digits(sg.number);
  if (bn.length < 13 || bn.length !== n.length || bn === n || commonPrefix(bn, n) < bn.length - 2) return null;
  if (!retailerHit(b.platform, t.description)) return null;
  if (b.cardId != null && b.cardId !== cardOf(accounts, t.accountId)) return null;
  const e = remainingChargeCents(b);
  if (e.min !== -t.amountCents || !inChargeWindow(b, t)) return null;
  const card = (a: number) => b.cardId == null || b.cardId === cardOf(accounts, a);
  for (const r of i.txns) {
    if (r.id === t.id) continue;
    const s = i.sug.get(r.id);
    const offered = s?.kind === 'order' ? s.orderIds.includes(b.id) : s?.kind === 'split' ? s.orderId === b.id : s?.kind === 'named_order' ? s.fitOrderId === b.id : false;
    if (offered || (r.amountCents < 0 && -r.amountCents === e.min && card(r.accountId) && inChargeWindow(b, r))) return null;
  }
  return b.id;
}

// ---- rewards redemption ----

/** A rewards-redemption credit whose cashback suggestion has exactly one option (exact, a set, or the oldest-first partial). */
export function rewardsAutoPick(sg: Suggestion | undefined, description: string): Extract<Suggestion, { kind: 'cashback' }>['options'][number] | null {
  if (sg?.kind !== 'cashback' || sg.portal || sg.options.length !== 1 || !REWARDS_REDEMPTION.test(description)) return null;
  return sg.options[0];
}

// ---- transfers ----

/** An earlier transfer the user linked (by hand or by a rule): the debit and credit rows' accounts and descriptions. */
export type PastTransfer = { debitAccountId: number; creditAccountId: number; debitDesc: string; creditDesc: string };

/** How far before it posted a purchase's printed date can be: a card purchase can post weeks after it was made. */
const DATE_BACK_DAYS = 30;
/** A 4-digit number that reads as the row's date: its year, or a month and day from DATE_BACK_DAYS before it posted to TRANSFER_DAYS after. */
function dateLike(n: string, postedDate: string): boolean {
  const y = Number(postedDate.slice(0, 4));
  if (Number(n) === y) return true;
  return [y - 1, y, y + 1].some(yy => {
    const iso = `${yy}-${n.slice(0, 2)}-${n.slice(2)}`, t = Date.parse(`${iso}T00:00:00Z`);
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== iso) return false;
    const back = dayDiff(iso, postedDate);
    return back <= DATE_BACK_DAYS && back >= -TRANSFER_DAYS;
  });
}

/** Words a reference number follows: "REF 4444", "CONF: 4444", "PMT ID 4444", "PAYMENT NO. 4444", "TRACE 4444", "CHECK 1043". */
const REF_WORDS = new Set([
  'ref', 'reference', 'conf', 'confirmation', 'confirm', 'id', 'no', 'nbr', 'num', 'number', 'trace', 'trc', 'auth', 'authorization',
  'seq', 'txn', 'trans', 'tran', 'trn', 'check', 'ck', 'chq', 'cheque', 'item', 'invoice', 'inv', 'order', 'serial', 'transaction',
]);
/** The text before a number ends with a reference word or a "#" ("CONF#", "NO.", "ID:"): the number is a reference, not a last four. */
const afterRefWord = (before: string): boolean => {
  const m = /([a-z]+|#)[^a-z\d#]*$/i.exec(before);
  return !!m && (m[1] === '#' || REF_WORDS.has(m[1].toLowerCase()));
};

/**
 * A description carries the other account's last four. Not a number that reads as the date ("CHECKCARD 0302" in March) and
 * not a store or reference number ("#4444", "REF 4444").
 */
function namesAccount(t: MatchTxn, other: MatchAccount | undefined): boolean {
  if (!other?.last4) return false;
  for (const m of t.description.matchAll(/(?<![\d#])\d{4}(?!\d)/g)) {
    if (m[0] === other.last4 && !dateLike(m[0], t.postedDate) && !afterRefWord(t.description.slice(0, m.index))) return true;
  }
  return false;
}

/** Words that make a debit something other than a card payment whatever else it says: person-to-person, wallets, loans, insurance, taxes. */
const NOT_CARD_PAY = new Set([
  'zelle', 'venmo', 'paypal', 'cashapp', 'popmoney',
  'loan', 'loans', 'ln', 'mortgage', 'mtg', 'heloc', 'lease', 'leasing', 'lending', 'lender', 'finance', 'financial', 'fin',
  'insurance', 'insur', 'ins',
  'tax', 'taxes', 'irs', 'usataxpymt', 'eftps', 'treas', 'treasury',
]);
const NOT_CARD_PAY_PAIRS = ['cash app', 'apple cash'];
export const notCardPayment = (description: string) => {
  const n = normDesc(description);
  return n.split(' ').some(w => NOT_CARD_PAY.has(w)) || NOT_CARD_PAY_PAIRS.some(p => ` ${n} `.includes(` ${p} `));
};

/**
 * Of the transfer pairs between two bank accounts that are unique both ways, the known ones: a description names the other
 * row's account by its last four, or the user already linked a transfer between these two accounts, same direction, with equal
 * normalized debit or credit text (with some letters in it). A payment to a card is left to cardPaymentPicks, whatever it says.
 */
export function transferAutoPicks(pairs: TransferPair[], txns: MatchTxn[], accounts: MatchAccount[], history: PastTransfer[], noRule: Set<number>): TransferPair[] {
  const byId = new Map(txns.map(t => [t.id, t]));
  const text = (s: string) => { const n = normDesc(s); return /[a-z]{3}/.test(n) ? n : null; };
  return pairs.filter(p => {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    if (!d || !c || noRule.has(d.id) || noRule.has(c.id) || d.matchStatus === 'matched' || c.matchStatus === 'matched') return false;
    const da = accounts.find(a => a.id === d.accountId), ca = accounts.find(a => a.id === c.accountId);
    if (ca?.creditCardId != null || da?.creditCardId != null) return false;
    if (namesAccount(d, ca) || namesAccount(c, da)) return true;
    const dn = text(d.description), cn = text(c.description);
    return history.some(h => h.debitAccountId === d.accountId && h.creditAccountId === c.accountId
      && ((dn != null && text(h.debitDesc) === dn) || (cn != null && text(h.creditDesc) === cn)));
  });
}

/** Words that say a row is a card payment. Bare "pay" is left out: "AMAZON PAY", "APPLE PAY" are wallets. */
const PAY_WORDS = new Set(['payment', 'payments', 'pymt', 'pmt', 'autopay', 'epay', 'directpay']);
/**
 * Words that make a card credit something other than the user's own payment though it says payment: a fee, a reversal or a
 * returned (NSF) payment, a refund, interest, an adjustment, cash back or rewards, an overpayment, a dispute, a merchant's or a
 * wallet's payment ("LATE PAYMENT FEE REVERSAL", "RETURNED PAYMENT", "MERCHANT PAYMENT RECEIVED", "PAYPAL PAYMENT").
 */
const NOT_PAYMENT = new Set([
  'fee', 'fees', 'reversal', 'reversed', 'reverse', 'refund', 'refunds', 'refunded', 'interest', 'cashback', 'rebate', 'adjustment', 'adj',
  'returned', 'return', 'returns', 'nsf', 'insufficient', 'chargeback', 'dispute', 'disputed', 'provisional', 'void', 'voided', 'stop',
  'cancelled', 'canceled', 'overpayment', 'overpayments', 'underpayment', 'merchant', 'reward', 'rewards', 'redemption', 'bonus', 'promo',
  'promotional', 'paypal', 'amazon', 'amzn', 'venmo', 'zelle', 'cashapp', 'klarna', 'affirm', 'afterpay', 'sezzle',
]);
const NOT_PAYMENT_PAIRS = ['cash back', 'balance transfer', 'cash advance', 'cash app', 'statement credit'];
/**
 * A description says payment: a pay word, or a word ending in "payment" ("EPAYMENT", "ONETIMEPAYMENT"), and none of the words
 * above (NOT_PAYMENT, NOT_PAYMENT_PAIRS).
 */
export const saysPayment = (description: string) => {
  const n = normDesc(description), w = n.split(' ');
  return w.some(x => PAY_WORDS.has(x) || x.endsWith('payment')) && !w.some(x => NOT_PAYMENT.has(x)) && !NOT_PAYMENT_PAIRS.some(p => ` ${n} `.includes(` ${p} `));
};
/** A bank debit says payment. "DIRECTPAY" counts only on the card's side: on a debit it is a tax payment ("IRS DIRECTPAY"). */
const debitSaysPayment = (description: string) => normDesc(description).split(' ').some(w => w !== 'directpay' && (PAY_WORDS.has(w) || w.endsWith('payment')));
const TRANSFER_WORDS = new Set(['transfer', 'xfer', 'trnsfr', 'tfr']);
const saysTransfer = (description: string) => normDesc(description).split(' ').some(w => TRANSFER_WORDS.has(w));
/** Every run of 4 or more digits in a description, as written: "#9090", "XXXX9090", "CRD9090" and "12349090" included. */
const digitRuns = (description: string) => (description.match(/\d{4,}/g) ?? []) as string[];
/**
 * Words a card's name can carry that say what kind of card it is, never which one: a name counts only with a word that is none
 * of these ("Gold Card", "Travel Rewards", "Cash Rewards" are no card's name). Generic words and words under 4 letters are
 * already gone (nameWords).
 */
const TIER_WORDS = new Set([
  'gold', 'platinum', 'silver', 'bronze', 'titanium', 'black', 'blue', 'green', 'rose', 'white', 'plus', 'elite', 'select',
  'preferred', 'premier', 'premium', 'prestige', 'reserve', 'signature', 'infinite', 'world', 'classic', 'standard', 'basic',
  'travel', 'cash', 'cashback', 'reward', 'rewards', 'points', 'miles', 'everyday', 'unlimited', 'secured', 'student',
  'personal', 'business', 'card', 'credit', 'visa', 'mastercard', 'bank', 'store',
]);
/**
 * Words any payment debit can carry whatever it pays: pay and transfer words, the channel, the account, references and
 * connectors. Not "auto", "bank", "check" or savings words: "CAPITAL ONE AUTO PMT" is a car loan, "TO SAV" a transfer.
 */
const GENERIC_DEBIT = new Set([
  'payment', 'payments', 'pymt', 'pmt', 'autopay', 'epay', 'pay', 'paymt', 'pmnt', 'bill', 'billpay',
  'transfer', 'xfer', 'trnsfr', 'tfr',
  'online', 'mobile', 'web', 'internet', 'phone', 'tel', 'telephone', 'electronic', 'elec', 'ach', 'eft', 'debit', 'dr',
  'recurring', 'sched', 'scheduled', 'onetime', 'one', 'time', 'banking',
  'account', 'acct', 'acc', 'chk', 'chkg', 'checking', 'card', 'crd', 'credit', 'cc',
  'to', 'from', 'for', 'in', 'of', 'the', 'via', 'by', 'on', 'your', 'thank', 'you', 'ending', 'end', 'last', 'no', 'nbr', 'num', 'number',
  'conf', 'confirmation', 'confirm', 'ref', 'reference', 'id', 'ppd', 'ccd', 'ctx', 'trace', 'des', 'co', 'coid', 'txn', 'trans', 'trn',
  'seq', 'sec', 'auth', 'iat',
]);
const masked = (w: string) => /^x+$/.test(w);
/** A generic word, a mask ("XXXX"), or "payment" glued to one ("EPAYMENT", "ONLINEPAYMENT", "AUTOPAYMENT"). */
const genericWord = (w: string): boolean => GENERIC_DEBIT.has(w) || masked(w)
  || (w.endsWith('payment') && (w === 'epayment' || w === 'autopayment' || GENERIC_DEBIT.has(w.slice(0, -7))));
/** Words after "to" or "for" that name an account, not a payee: "TO CARD 4444", "FOR ACCT XXXX2222". */
const ACCOUNT_WORDS = new Set(['account', 'acct', 'acc', 'chk', 'chkg', 'checking', 'card', 'crd', 'credit', 'cc']);
/**
 * The words of a description that may name a payee, a merchant or another card: every word but the generic words, numbers,
 * masks and `mine` (one card's own name words). Any script counts ("株式会社", "ÉÉÉ"), so does a single letter ("TO J S"),
 * letters glued to a number ("ATT01", "JD99", "ABC123"; not "CRD9090" or "XXXX9090", generic and a mask), and the word after
 * "to" or "for" ("TO NO ONE") unless it is an account word, a mask, a number or `mine`; a "to" or "for" at the end counts too.
 * "no" is generic only before a number ("NO. 4444"), "one" and "time" only together ("ONE TIME").
 */
function leftover(description: string, mine: ReadonlySet<string> = new Set()): string[] {
  const text = description.normalize('NFKC').toLowerCase().replace(/\be[\s-]+(pay|payment|pmt|pymt)\b/g, 'e$1');
  const toks: { w: string; num: boolean }[] = [];
  for (const piece of text.split(/[^\p{L}\p{N}\p{M}]+/u)) for (const w of piece.match(/[0-9]+|[^0-9]+/g) ?? []) toks.push({ w, num: /^[0-9]/.test(w) });
  const out: string[] = [], forced = new Set<number>();
  toks.forEach(({ w, num }, i) => {
    if (num) return;
    const next = toks[i + 1], prev = toks[i - 1];
    if (forced.has(i)) { out.push(w); return; }
    if (w === 'to' || w === 'for') {
      let j = i + 1;
      while (j < toks.length && (toks[j].w === 'the' || toks[j].w === 'your')) j++;
      const n = toks[j];
      if (!n) out.push(w);
      else if (!n.num && !masked(n.w) && !ACCOUNT_WORDS.has(n.w) && !mine.has(n.w)) forced.add(j);
      return;
    }
    if (mine.has(w)) return;
    if (w === 'no') { if (!next || !(next.num || masked(next.w))) out.push(w); return; }
    if (w === 'one') { if (next?.w !== 'time') out.push(w); return; }
    if (w === 'time') { if (prev?.w !== 'one') out.push(w); return; }
    if (!genericWord(w)) out.push(w);
  });
  return out;
}
/** A last four as a word may carry it: "4444", "(4444)", "XXXX4444", "****4444", "...4444", "CRD4444". Never "#4444". */
const FOUR = /^(?:\(|[x*]+|\.{2,}|crd|card|acct|acc|chk)?(\d{4})[)\],;:.]?$/i;
/**
 * The 4-digit numbers that stand alone in a description: not part of a longer number, not "#4444", not in a phone number or
 * a dashed, dotted or spaced group of numbers ("800-555-4444", "800 555 4444", "1234 5678"), and not a reference number
 * ("REF 4444", "CONF: 4444", "PMT ID 4444", "NO. 4444", "# 4444").
 */
function cleanFours(description: string): string[] {
  const w = description.split(/\s+/).filter(Boolean);
  return w.flatMap((x, i) => {
    const m = FOUR.exec(x);
    if (!m || (i > 0 && /\d[^a-z\d]*$/i.test(w[i - 1])) || (i + 1 < w.length && /^[^a-z\d]*\d/i.test(w[i + 1]))) return [];
    if (afterRefWord(w.slice(0, i).join(' '))) return [];
    return [m[1]];
  });
}

/**
 * Card issuers, as a debit names them. A card known by one name word ("Freedom") counts only with the card's last four or one
 * of these that is in the card's names too ("CHASE FREEDOM"): "FREEDOM MOBILE PAYMENT" could pay anything called Freedom.
 */
const ISSUER_WORDS = new Set([
  'chase', 'citi', 'citibank', 'citicard', 'citicards', 'amex', 'discover', 'barclays', 'barclaycard', 'synchrony', 'syncb',
  'comenity', 'wellsfargo', 'bofa', 'usaa', 'penfed', 'applecard', 'gsbank', 'goldman', 'capitalone', 'capone',
]);
const ISSUER_PAIRS = ['capital one', 'american express', 'wells fargo', 'bank of america', 'us bank', 'navy federal', 'apple card', 'goldman sachs', 'credit one'];

/** Optional inputs of cardPaymentPicks. */
export type CardPaymentMore = {
  /** Pending rows: never linked, but each is a rival like an open row (the same payment, or another, still to post). */
  pending?: MatchTxn[];
  /** Every number of each card by card id (CreditCard.last4 and its other last fours), those with no account here included. */
  cardLastFours?: CardLastFours;
};

/**
 * Card payments the unique-and-known step cannot settle: a debit on a bank account paying a credit on a card account whose
 * description says payment (not a fee, reversal, refund, interest or cash back). `txns` are the open rows; `names`: each card
 * account's names (its bank name, its card's name); `cardNames`: every card's name by card id, those with no account here
 * included. A wrong link is worse than none: a pair links only when it is known, it is the only known candidate of both rows,
 * the debit has no candidate on a bank account, and the amount leaves no choice.
 * The card a debit names (its target), from the debit alone. It says payment (or transfer, for a last four), is not a
 * person-to-person, wallet, loan, insurance or tax debit, and
 *  - carries a last four only that card has, standalone ("CRD 4444", "XXXX4444"; not "#4444", not a reference number such as
 *    "REF 4444", not a phone number, not a date, not its own account's), or, with no such number, every word of one of that
 *    card's names, one of them not a tier word ("NIMBUS GOLD", never "GOLD" alone) and one no other card's names have, and no
 *    such word of another card; a name of one word also needs an issuer word of the card's names ("CHASE FREEDOM");
 *  - carries no other 4-digit number that is an account's or a card's, or that no one has, standalone;
 *  - has nothing left once pay, transfer, channel, account and reference words, numbers, masks and that card's own name words
 *    are gone (leftover): "SOUTHWEST GAS PAYMENT", "CAPITAL ONE AUTO PMT", "BILL PAY TO CITY WATER", "PMT TO J S" name no card.
 * Known, from evidence about the debit or the pair, never the credit's text alone:
 *  - the debit's target is the card ('card');
 *  - a debit with a target names another card: never this one, whatever else is known;
 *  - the user linked a debit with this same text before, from this same bank account, and the text was only ever linked to
 *    this card (from any account); text that names no payee ("ONLINE PAYMENT") is never learned ('learned');
 *  - the debit is generic (nothing left at all: no name, no payee) and says payment, and the card credit carries the bank
 *    account's last four, standalone and no other account's or the card's own ('bank'; "FROM ACCOUNT ENDING IN 2222" with a
 *    transfer word too).
 * Learned and bank evidence also need the debit to carry no other number of 4 or more digits (dates included; the card's and
 * the bank's last four, and for learned text a number the learned text had too, are fine).
 * Every kind of evidence needs the card credit to say it is a payment (or "FROM ACCOUNT ENDING IN" the bank's number) and to
 * carry no number of 4 or more digits but the debit's own account's last four and the card's own: a credit that names any
 * other account, tracked or not ("PAYMENT FROM CHK 9876"), is that account's payment, or it is unclear whose.
 * The amount leaves no choice, for every kind of evidence: among the open and pending rows of that amount, no credit on
 * another account near the debit (on another card, fine when the debit names that other card), and no bank debit near the
 * credit on any bank account, the debit's own included (fine when it names another card).
 * This is the only place a payment to a card links on its own: transferAutoPicks leaves them all here.
 */
export function cardPaymentPicks(
  txns: MatchTxn[], accounts: MatchAccount[], history: PastTransfer[], noRule: Set<number>, names: Map<number, string[]>,
  cardNames: Map<number, string> = new Map(), more: CardPaymentMore = {},
): TransferPair[] {
  const byId = new Map(txns.map(t => [t.id, t]));
  const acct = new Map(accounts.map(a => [a.id, a]));
  const isCard = (id: number) => acct.get(id)?.creditCardId != null;
  // Two accounts on one credit card are one card.
  const cardKey = (id: number) => { const c = acct.get(id)?.creditCardId; return c != null ? `card:${c}` : `acct:${id}`; };
  // Each card's names, every card of the user's included: as word sets (nameWords), and every word of them (nameToks).
  const nameSets = new Map<string, Set<string>[]>(), nameToks = new Map<string, Set<string>>(), nameText = new Map<string, string[]>();
  const addName = (k: string, n: string) => {
    const w = nameWords([n]);
    if (w.size) (nameSets.get(k) ?? nameSets.set(k, []).get(k)!).push(w);
    const all = nameToks.get(k) ?? nameToks.set(k, new Set()).get(k)!;
    for (const x of normDesc(n).split(' ')) if (x) all.add(x);
    (nameText.get(k) ?? nameText.set(k, []).get(k)!).push(` ${normDesc(n)} `);
  };
  for (const [id, ns] of names) if (isCard(id)) for (const n of ns) addName(cardKey(id), n);
  for (const [cid, n] of cardNames) addName(`card:${cid}`, n);
  const words = new Map([...nameSets].map(([k, sets]) => [k, new Set(sets.flatMap(w => [...w]))]));
  const own = new Map([...words].map(([k, w]) => [k, new Set([...w].filter(x => ![...words].some(([k2, w2]) => k2 !== k && w2.has(x))))]));
  // Whose each last four is: an account's (a card's accounts as that card), and every number of every card.
  const owners = new Map<string, Set<string>>();
  const addOwner = (n: string, k: string) => (owners.get(n) ?? owners.set(n, new Set()).get(n)!).add(k);
  for (const a of accounts) if (a.last4) addOwner(a.last4, cardKey(a.id));
  for (const [cid, fs] of more.cardLastFours ?? []) for (const f of fs) addOwner(f, `card:${cid}`);
  const only = (n: string) => { const o = owners.get(n); return o?.size === 1 ? [...o][0] : null; };
  // The card credit names the bank account: its last four standalone, that account's alone (not the card's too), and no other
  // account's number beside it.
  const namesBank = (c: MatchTxn, bank: MatchAccount | undefined) => {
    if (!bank?.last4 || only(bank.last4) !== cardKey(bank.id)) return false;
    const ns = cleanFours(c.description).filter(n => !dateLike(n, c.postedDate));
    return ns.includes(bank.last4) && ns.every(n => n === bank.last4 || !owners.has(n) || only(n) === cardKey(c.accountId));
  };
  // "FROM ACCOUNT ENDING IN 2222": the card credit names the bank account whether or not it says payment.
  const endingIn = (c: MatchTxn, bank: MatchAccount | undefined) => /\bfrom\s+(?:\w+\s+)?account\s+ending\s+in\b/i.test(c.description) && namesBank(c, bank);
  // Every number of 4+ digits on the card credit ends in the debit's own account's last four or the card's own, that account's
  // or card's alone: no other account, tracked or not, no reference, no date.
  const creditNumbersOk = (d: MatchTxn, c: MatchTxn) => digitRuns(c.description).every(n => {
    const o = only(n.slice(-4));
    return o != null && (o === cardKey(d.accountId) || o === cardKey(c.accountId));
  });
  const creditOk = (d: MatchTxn, c: MatchTxn) => creditNumbersOk(d, c)
    && (saysPayment(c.description) || (!notCardPayment(d.description) && endingIn(c, acct.get(d.accountId))));
  // The debit carries a number of 4+ digits whose last four are neither the card's nor its own account's, and not in `allowed`.
  const otherNumber = (d: MatchTxn, c: MatchTxn, allowed = new Set<string>()) => {
    const mine = [acct.get(c.accountId)?.last4, acct.get(d.accountId)?.last4];
    return digitRuns(d.description).some(n => !allowed.has(n) && !mine.includes(n.slice(-4)));
  };
  // A name of one word ("Freedom", "Zephyr") counts only beside a second name word of the card ("DELTA SKYMILES"), or an issuer
  // word or pair in the debit that is in one of the card's names too ("CHASE FREEDOM", "DISCOVER", "CAPITAL ONE").
  const issuer = (key: string, dn: string, toks: Set<string>) => [...toks].some(x => ISSUER_WORDS.has(x) && !!nameToks.get(key)?.has(x))
    || ISSUER_PAIRS.some(p => ` ${dn} `.includes(` ${p} `) && (nameText.get(key) ?? []).some(n => n.includes(` ${p} `)));
  const named = (key: string, dn: string) => {
    const toks = new Set(dn.split(' '));
    return (nameSets.get(key) ?? []).some(w => [...w].every(x => toks.has(x)) && [...w].some(x => !TIER_WORDS.has(x)) && [...w].some(x => own.get(key)?.has(x))
      && (w.size > 1 || [...(words.get(key) ?? [])].filter(x => toks.has(x)).length > 1 || issuer(key, dn, toks)))
      && ![...own].some(([k, w]) => k !== key && [...w].some(x => toks.has(x)));
  };
  // The card a debit names (see above), or null.
  const targets = new Map<number, string | null>();
  const findTarget = (d: MatchTxn): string | null => {
    if (d.amountCents >= 0 || isCard(d.accountId) || notCardPayment(d.description)) return null;
    const pays = debitSaysPayment(d.description);
    if (!pays && !saysTransfer(d.description)) return null;
    const mine = acct.get(d.accountId)?.last4;
    const nums = (ns: string[]) => ns.filter(n => n !== mine && !dateLike(n, d.postedDate));
    const byNumber = new Set<string>();
    for (const n of nums(cleanFours(d.description))) { const k = only(n); if (k == null) return null; byNumber.add(k); }
    let key: string;
    if (byNumber.size > 1) return null;
    if (byNumber.size === 1) key = [...byNumber][0];
    else {
      if (!pays) return null;
      const dn = normDesc(d.description);
      const hit = [...nameSets.keys()].filter(k => named(k, dn));
      if (hit.length !== 1) return null;
      key = hit[0];
    }
    if (!key.startsWith('card:')) return null; // a bank account's number: a transfer
    // "#6666", "12346666": not a last four, but one that is another account's may still mean it
    if (nums(digitRuns(d.description).map(r => r.slice(-4))).some(n => owners.has(n) && only(n) !== key)) return null;
    return leftover(d.description, nameToks.get(key)).length ? null : key;
  };
  const target = (d: MatchTxn) => { if (!targets.has(d.id)) targets.set(d.id, findTarget(d)); return targets.get(d.id)!; };
  // 'card': the debit names the card. 'bank': the card names the bank. 'learned': the debit's text was linked to this card.
  const known = (d: MatchTxn, c: MatchTxn): 'card' | 'bank' | 'learned' | false => {
    if (!isCard(c.accountId) || isCard(d.accountId) || !creditOk(d, c)) return false;
    const key = cardKey(c.accountId), t = target(d), bank = acct.get(d.accountId);
    if (t != null) return t === key ? 'card' : false;
    const dn = normDesc(d.description);
    if (/[a-z]{3}/.test(dn) && leftover(d.description).length > 0) {
      const past = history.filter(h => !isCard(h.debitAccountId) && normDesc(h.debitDesc) === dn);
      const here = past.filter(h => h.debitAccountId === d.accountId);
      const to = new Set(past.map(h => cardKey(h.creditAccountId)));
      if (here.length && to.size === 1 && to.has(key) && !otherNumber(d, c, new Set(here.flatMap(h => digitRuns(h.debitDesc))))) return 'learned';
    }
    const generic = !notCardPayment(d.description) && leftover(d.description).length === 0;
    if (generic && !otherNumber(d, c) && namesBank(c, bank) && (debitSaysPayment(d.description) || (saysTransfer(d.description) && endingIn(c, bank)))) return 'bank';
    return false;
  };
  const isOpen = (t: MatchTxn) => t.matchStatus === 'unmatched' || t.matchStatus === 'suggested';
  const near = (a: MatchTxn, b: MatchTxn) => Math.abs(dayDiff(a.postedDate, b.postedDate)) <= TRANSFER_DAYS;
  const pool = [...txns.filter(isOpen), ...(more.pending ?? [])];
  const namesOther = (d: MatchTxn, k: string) => { const t = target(d); return t != null && t !== k; };
  const alone = (d: MatchTxn, c: MatchTxn) => !pool.some(r => r.id !== d.id && r.id !== c.id && Math.abs(r.amountCents) === Math.abs(d.amountCents)
    && (r.amountCents > 0
      ? r.accountId !== d.accountId && near(r, d) && !(isCard(r.accountId) && namesOther(d, cardKey(r.accountId)))
      : !isCard(r.accountId) && near(r, c) && !namesOther(r, cardKey(c.accountId))));
  const cands = transferCandidates(txns, accounts);
  const kn = new Map<number, number>(), isKnown = new Map<string, boolean>(), toBank = new Set<number>();
  for (const p of cands) {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    const k = !!d && !!c && known(d, c) !== false && alone(d, c);
    isKnown.set(`${p.aId}:${p.bId}`, k);
    if (c && !isCard(c.accountId)) toBank.add(p.aId);
    if (k) for (const id of [p.aId, p.bId]) kn.set(id, (kn.get(id) ?? 0) + 1);
  }
  return cands.filter(p => {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    if (!d || !c || noRule.has(d.id) || noRule.has(c.id) || isCard(d.accountId) || !isCard(c.accountId) || !creditOk(d, c)) return false;
    return isKnown.get(`${p.aId}:${p.bId}`)! && kn.get(d.id) === 1 && kn.get(c.id) === 1 && !toBank.has(d.id);
  }).map(({ aId, bId, days }) => ({ aId, bId, days }));
}

// ---- Personal by precedent ----

export type PrecedentRow = { id: number; accountId: number; amountCents: number; description: string; matchStatus: string; links: LinkLite[] };
const keyOf = (accountId: number, amountCents: number, description: string) => `${accountId}|${Math.sign(amountCents)}|${normDesc(description)}`;

export type PrecedentPlan = { auto: number[]; suggest: Map<number, number> };

/**
 * `open`: rows with no suggestion that nothing handled. `history`: matched or ignored rows with their links. Rows on a key
 * (account, sign, normalized description) the user alone marked Personal are precedents: two or more link Personal, one
 * suggests it. A key where any row has another kind of link (anyone's) or was ignored is skipped, so are descriptions with a
 * long number (an order or a reference), almost no letters, or a shop the user has orders with. Links made by auto:precedent
 * or a rule are not precedents.
 */
export function precedentPlan(open: MatchTxn[], history: PrecedentRow[], platforms: string[]): PrecedentPlan {
  const plan: PrecedentPlan = { auto: [], suggest: new Map() };
  const prec = new Map<string, { id: number; amountCents: number }[]>(), bad = new Set<string>();
  for (const h of history) {
    const k = keyOf(h.accountId, h.amountCents, h.description);
    const plainPersonal = (l: LinkLite) => l.kind === 'personal' && l.refId === 0;
    if (h.matchStatus === 'ignored' || h.links.some(l => !plainPersonal(l))) bad.add(k);
    else if (h.links.length === 1 && h.links[0].matchedBy === 'user') (prec.get(k) ?? prec.set(k, []).get(k)!).push({ id: h.id, amountCents: h.amountCents });
  }
  for (const t of open) {
    if (t.amountCents === 0 || /\d{8,}/.test(t.description) || (normDesc(t.description).match(/[a-z]/g) ?? []).length < 3) continue;
    if (platforms.some(p => retailerHit(p, t.description))) continue;
    // Same text but another amount is another purchase: a precedent counts only within 10% of the row's amount or $5, whichever is more.
    const k = keyOf(t.accountId, t.amountCents, t.description), tol = Math.max(500, Math.round(Math.abs(t.amountCents) * 0.1));
    const ids = (prec.get(k) ?? []).filter(p => Math.abs(p.amountCents - t.amountCents) <= tol).map(p => p.id);
    if (bad.has(k) || ids.length === 0) continue;
    if (ids.length >= 2) plan.auto.push(t.id);
    else plan.suggest.set(t.id, ids[0]);
  }
  return plan;
}
