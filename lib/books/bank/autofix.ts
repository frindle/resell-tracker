// Auto-fixes the matcher makes on its own (service.ts runMatchingInner), whether or not accounting.autoMatch is on. Each is a
// pure decision over plain data; the caller reads the rows, calls these, and writes the links.
//  - namedSwap: a charge names an order an amount-only pick took: swap the two links.
//  - nearNumberPick: a charge names an order number one or two digits off a tracker order.
//  - rewardsAutoPick: a rewards redemption with one answer.
//  - transferAutoPicks: a transfer between two bank accounts that is unique and known.
//  - cardPaymentPicks: a bank debit paying a card, on positive evidence only (the owner's own hand links, or the card's last four).
//  - precedentPlan: Personal, like rows the user already marked Personal.

import { addDays } from '../dates.ts';
import {
  dayDiff, expectedChargeCents, inChargeWindow, orderCovered, orderNumberHit, remainingChargeCents, retailerHit, REWARDS_REDEMPTION,
  TRANSFER_DAYS, transferCandidates, type CardLastFours, type MatchAccount, type MatchOrder, type MatchTxn, type Suggestion, type TransferPair,
} from '../match.ts';
import { debitKey, hasOddDigits, lastFoursIn, learnedKey, learnedRules, readable } from './cardPayments.ts';
import { postedCopies, type CopyRow } from './dedupe.ts';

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

/** A rewards-redemption credit whose cashback suggestion has exactly one option: exact at once, a partial over the card's charges once `settled`. A partial by order date is a guess: left for review. */
export function rewardsAutoPick(sg: Suggestion | undefined, description: string, settled: boolean): Extract<Suggestion, { kind: 'cashback' }>['options'][number] | null {
  if (sg?.kind !== 'cashback' || sg.portal || sg.options.length !== 1 || !REWARDS_REDEMPTION.test(description)) return null;
  const [o] = sg.options;
  return o.partial && !(o.byCharge && settled) ? null : o;
}

// ---- transfers ----

/**
 * An earlier link of a debit made by hand or by a rule (never an auto link), of any kind (`kind`, a transfer when absent): the
 * debit row's account and text, and where it went: `creditAccountId`, the account of a transfer's other row (`creditDesc` its
 * text) or a card payment's card account (no text), null for any other kind (Personal, a cost, an order...). `byHand`: a person
 * made it (only those teach cardPaymentPicks); `debitId`: the debit row's id. See loadDebitLinks.
 */
export type PastTransfer = { debitAccountId: number; creditAccountId: number | null; debitDesc: string; creditDesc: string; byHand?: boolean; debitId?: number; kind?: string };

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
  if (!other?.last4 || hasOddDigits(t.description)) return false;
  const text = readable(t.description);
  for (const m of text.matchAll(/(?<![\d#])\d{4}(?!\d)/g)) {
    if (m[0] === other.last4 && !dateLike(m[0], t.postedDate) && !afterRefWord(text.slice(0, m.index))) return true;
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
/** normDesc of the text as every card-payment rule reads it (readable: NFKC, format characters removed). */
const plain = (s: string) => normDesc(readable(s));
export const notCardPayment = (description: string) => {
  const n = plain(description);
  return n.split(' ').some(w => NOT_CARD_PAY.has(w)) || NOT_CARD_PAY_PAIRS.some(p => ` ${n} `.includes(` ${p} `));
};

/**
 * Of the transfer pairs between two bank accounts that are unique both ways, the known ones: a description names the other
 * row's account by its last four, or the user already linked a transfer between these two accounts, same direction, with equal
 * normalized debit or credit text (with some letters in it; normDesc drops digits, a transfer's reference changes every time).
 * Never when an earlier link (by hand or rule, any kind: a transfer elsewhere, a card payment, Personal...) of the debit's text
 * went anywhere but the credit's account: the exact text (debitKey) when the description names the account, the normalized
 * text when it rests on history. Any pair touching a card account is left to cardPaymentPicks, whatever it says: a payment to
 * a card, a cash advance or a card-to-card move is never linked here.
 */
export function transferAutoPicks(pairs: TransferPair[], txns: MatchTxn[], accounts: MatchAccount[], history: PastTransfer[], noRule: Set<number>): TransferPair[] {
  const byId = new Map(txns.map(t => [t.id, t]));
  const text = (s: string) => { const n = normDesc(readable(s)); return /[a-z]{3}/.test(n) ? n : null; };
  return pairs.filter(p => {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    if (!d || !c || noRule.has(d.id) || noRule.has(c.id) || d.matchStatus === 'matched' || c.matchStatus === 'matched') return false;
    if (hasOddDigits(d.description) || hasOddDigits(c.description)) return false;
    const da = accounts.find(a => a.id === d.accountId), ca = accounts.find(a => a.id === c.accountId);
    if (ca?.creditCardId != null || da?.creditCardId != null) return false;
    const elsewhere = (same: (h: PastTransfer) => boolean) => history.some(h => same(h) && !((h.kind ?? 'transfer') === 'transfer' && h.creditAccountId === c.accountId));
    if (namesAccount(d, ca) || namesAccount(c, da)) { const k = debitKey(d.description); return k == null || !elsewhere(h => debitKey(h.debitDesc) === k); }
    const dn = text(d.description), cn = text(c.description);
    if (dn != null && elsewhere(h => text(h.debitDesc) === dn)) return false;
    return history.some(h => (h.kind ?? 'transfer') === 'transfer' && h.debitAccountId === d.accountId && h.creditAccountId === c.accountId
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
 * above (NOT_PAYMENT, NOT_PAYMENT_PAIRS). A hint for suggestions only: no auto link rests on it (cardPaymentPicks).
 */
export const saysPayment = (description: string) => {
  const n = plain(description), w = n.split(' ');
  return w.some(x => PAY_WORDS.has(x) || x.endsWith('payment')) && !w.some(x => NOT_PAYMENT.has(x)) && !NOT_PAYMENT_PAIRS.some(p => ` ${n} `.includes(` ${p} `));
};
/** A bank debit says payment. "DIRECTPAY" counts only on the card's side: on a debit it is a tax payment ("IRS DIRECTPAY"). */
const debitSaysPayment = (description: string) => plain(description).split(' ').some(w => w !== 'directpay' && (PAY_WORDS.has(w) || w.endsWith('payment')));
const TRANSFER_WORDS = new Set(['transfer', 'xfer', 'trnsfr', 'tfr']);
const saysTransfer = (description: string) => plain(description).split(' ').some(w => TRANSFER_WORDS.has(w));
/** Every run of 4 or more digits in a description, as written: "#9090", "XXXX9090", "CRD9090" and "12349090" included. */
const digitRuns = (description: string) => (readable(description).match(/\d{4,}/g) ?? []) as string[];
/** Digit groups split by any run of anything but letters, digits and "/" joined into one number ("55 55", "55-55", "55.55" are 5555). */
const joinGroups = (text: string) => text.replace(/(\p{Nd})[^\p{L}\p{M}\p{Nd}/]+(?=\p{Nd})/gu, '$1');
/** The 4-digit runs of a description after joining split groups: the last four of each joined run of 4 or more digits. */
const joinedRuns = (description: string) => (joinGroups(readable(description)).match(/\d{4,}/g) ?? []).map(r => r.slice(-4));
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
  const text = readable(description).toLowerCase().replace(/\be[\s-]+(pay|payment|pmt|pymt)\b/g, 'e$1');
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
  const w = readable(description).split(/\s+/).filter(Boolean);
  return w.flatMap((x, i) => {
    const m = FOUR.exec(x);
    if (!m || (i > 0 && /\d[^a-z\d]*$/i.test(w[i - 1])) || (i + 1 < w.length && /^[^a-z\d]*\d/i.test(w[i + 1]))) return [];
    if (afterRefWord(w.slice(0, i).join(' '))) return [];
    return [m[1]];
  });
}

/** Optional inputs of cardPaymentPicks. */
export type CardPaymentMore = {
  /** Pending rows: never linked, but each is a rival like an open row (the same payment, or another, still to post). */
  pending?: MatchTxn[];
  /** Every number of each card by card id (CreditCard.last4 and its other last fours), those with no account here included. */
  cardLastFours?: CardLastFours;
};

/**
 * The exact texts card issuers print on the owner's own payment, as cardCreditForm gives them. Short and exact, no word
 * matching: any other text ("BAL TRANSFER PAYMENT", "PAYMENT RTN", "PYPL PAYMENT") is a suggestion until the owner links it by hand.
 */
export const ISSUER_PAYMENT_FORMS: ReadonlySet<string> = new Set([
  'payment thank you', 'autopay payment thank you', 'online payment thank you', 'mobile payment thank you', 'payment received thank you',
]);
/** "CONF#xn4g34c8j": a confirmation code is random letters and digits, new on every payment. One with no letter stays: it may be an account's number. */
const noConfCode = (s: string) => readable(s).replace(/\b(conf)\s*#\s*(?=\S*[a-z])[a-z0-9]+/gi, '$1');
/** A card credit's text as rule 1 compares it: readable(), its confirmation code dropped, lowercase, digits removed, every run of anything but letters one space. Null with no letter. */
export function cardCreditForm(s: string): string | null {
  const f = noConfCode(s).toLowerCase().replace(/\p{Nd}+/gu, '').replace(/[^\p{L}\p{M}]+/gu, ' ').trim();
  return /\p{L}/u.test(f) ? f : null;
}
/**
 * Rule 2: a card credit carries no number but the debit account's own last four (or its end). Read after NFKC with format
 * characters (zero-width spaces and the like) removed (readable); a digit outside 0-9 that is left (Arabic-Indic and the like)
 * refuses. Digit groups split by any run of anything but letters, digits and "/" (spaces, dashes, dots, commas...) are joined
 * ("98-76", "98  76", "98..76", "98 - 76" are 9876; a date written with "/" is not). Every run of 3 or more digits, joined and
 * as written, must be `bankLast4` or a suffix of it: "987 6" refuses though joined it is 9876.
 */
export function creditNumbersOk(description: string, bankLast4: string | null | undefined): boolean {
  if (hasOddDigits(description)) return false;
  const text = noConfCode(description);
  const joined = joinGroups(text);
  const ok = (r: string) => !!bankLast4 && r.length <= bankLast4.length && bankLast4.endsWith(r);
  return [...(joined.match(/\p{Nd}{3,}/gu) ?? []), ...(text.match(/\p{Nd}{3,}/gu) ?? [])].every(ok);
}

/**
 * Card payments the unique-and-known step cannot settle: a debit on a bank account paying a credit on a card account. A wrong
 * link silently breaks the books and a missed one costs a click, so a pair links only on positive evidence: what the owner
 * already confirmed, or a fact that names the card. A word list (notCardPayment, leftover) may refuse a pair, never link one.
 * Every rule holds:
 *  1. Card side: the credit's text (cardCreditForm) is one of ISSUER_PAYMENT_FORMS, or a credit text on this same card that the
 *     owner linked by hand to a bank debit before.
 *  2. The credit carries no number but the debit account's own last four (creditNumbersOk), and no other account or card has
 *     that number.
 *  3. Debit side, learned: the owner linked this exact text (debitKey, digits kept) from this same bank account by hand to
 *     cards LEARN_MIN times or more, and no link of it from any account, of any kind, went anywhere but a card (learnedRules).
 *     Which card does not matter ("AMEX EPAYMENT" pays three of them): the credit's card is the one paid, and rule 5 makes the
 *     pair the only one. The debit carries no other card's last four; or
 *  4. Debit side, certain: the debit names the card by its last four, standalone ("CRD 4444", "XXXX4444"; not "#4444", a
 *     reference number such as "REF 4444", a phone number, a date or its own account's), a number only that card has; it says
 *     payment or transfer, is not a person-to-person, wallet, loan, insurance or tax debit, carries no other account's or card's
 *     number (a number some tracked account or card has is never read as a date; the debit account's own is skipped only when
 *     nothing else has it), and has nothing left once pay, transfer, channel, account and reference words, numbers and the
 *     card's own name words are gone (leftover). A card name alone, an issuer word alone or a payee-less text is a suggestion.
 *  Under rule 4 an earlier link (by hand or rule, of any kind) of this exact text (debitKey), from any account, to anything but
 *  this card refuses. Under both so does a digit outside 0-9 left after readable() anywhere in the debit or the credit.
 *  5. One to one: among the open and pending rows of the amount, the credit is the only credit on another account (card or
 *     bank) within TRANSFER_DAYS of the debit, and the debit the only bank debit within TRANSFER_DAYS of the credit. A tie is a
 *     suggestion.
 * `txns` are the open rows; `names` (each card account's names) and `cardNames` (every card's name by card id): words that are
 * not a payee in a debit naming that card. This is the only place a payment to a card links on its own as a transfer:
 * transferAutoPicks leaves them all here.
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
  // Every word of each card's names (its accounts' and its card's).
  const nameToks = new Map<string, Set<string>>();
  const addName = (k: string, n: string) => { const all = nameToks.get(k) ?? nameToks.set(k, new Set()).get(k)!; for (const x of plain(n).split(' ')) if (x) all.add(x); };
  for (const [id, ns] of names) if (isCard(id)) for (const n of ns) addName(cardKey(id), n);
  for (const [cid, n] of cardNames) addName(`card:${cid}`, n);
  // Whose each last four is: an account's (a card's accounts as that card), and every number of every card.
  const owners = new Map<string, Set<string>>();
  const addOwner = (n: string, k: string) => (owners.get(n) ?? owners.set(n, new Set()).get(n)!).add(k);
  for (const a of accounts) if (a.last4) addOwner(a.last4, cardKey(a.id));
  for (const [cid, fs] of more.cardLastFours ?? []) for (const f of fs) addOwner(f, `card:${cid}`);
  const only = (n: string) => { const o = owners.get(n); return o?.size === 1 ? [...o][0] : null; };

  // Rule 1: the card credit texts the owner linked by hand (a transfer from a bank debit to the card's credit row), by card.
  const past = history.filter(h => !isCard(h.debitAccountId));
  const handForms = new Map<string, Set<string>>();
  for (const h of past) {
    const to = h.creditAccountId;
    const f = h.byHand && (h.kind ?? 'transfer') === 'transfer' && to != null && isCard(to) ? cardCreditForm(h.creditDesc) : null;
    if (f) { const k = cardKey(to!); (handForms.get(k) ?? handForms.set(k, new Set()).get(k)!).add(f); }
  }
  const cardSide = (c: MatchTxn) => { const f = cardCreditForm(c.description); return f != null && (ISSUER_PAYMENT_FORMS.has(f) || !!handForms.get(cardKey(c.accountId))?.has(f)); };
  const dest = (h: PastTransfer) => (h.creditAccountId != null ? cardKey(h.creditAccountId) : `kind:${h.kind ?? 'transfer'}`);
  const isCardDest = (to: string) => to.startsWith('card:');
  // Any card counts as one place here.
  const rules = learnedRules(past.map(h => ({ accountId: h.debitAccountId, description: h.debitDesc, to: isCardDest(dest(h)) ? 'card' : dest(h), byHand: !!h.byHand, id: h.debitId })));
  // Where every earlier link of each exact text went, from any account.
  const went = new Map<string, Set<string>>();
  for (const h of history) { const k = debitKey(h.debitDesc); if (k != null) (went.get(k) ?? went.set(k, new Set()).get(k)!).add(dest(h)); }
  const namesOtherCard = (d: MatchTxn, key: string) => lastFoursIn(d.description).some(n => [...(owners.get(n) ?? [])].some(k => k !== key && k.startsWith('card:')));
  // Rule 3.
  const paysCards = (d: MatchTxn) => {
    const k = learnedKey(d.accountId, d.description);
    return k != null && rules.get(k) === 'card' && !hasOddDigits(d.description) && [...went.get(debitKey(d.description)!)!].every(isCardDest);
  };
  // An earlier link (hand or rule, any kind) of this exact text, from any account, went somewhere else.
  const linkedElsewhere = (d: MatchTxn, key: string) => {
    const k = debitKey(d.description);
    return k != null && [...(went.get(k) ?? [])].some(to => to !== key);
  };
  // Rule 4: the card a debit names by its last four (see above), or null.
  const targets = new Map<number, string | null>();
  const findTarget = (d: MatchTxn): string | null => {
    if (hasOddDigits(d.description) || notCardPayment(d.description) || (!debitSaysPayment(d.description) && !saysTransfer(d.description))) return null;
    // The debit account's own number is skipped only when no other account or card has it.
    const mine = acct.get(d.accountId)?.last4, own = mine && only(mine) === cardKey(d.accountId) ? mine : undefined;
    // A number some tracked account or card has is never read as a date, whatever the day: it may name that account, so refuse.
    if (cleanFours(d.description).some(n => n !== own && owners.has(n) && dateLike(n, d.postedDate))) return null;
    const nums = (ns: string[]) => ns.filter(n => n !== own && !dateLike(n, d.postedDate));
    const byNumber = new Set<string>();
    for (const n of nums(cleanFours(d.description))) { const k = only(n); if (k == null) return null; byNumber.add(k); }
    if (byNumber.size !== 1) return null;
    const key = [...byNumber][0];
    if (!key.startsWith('card:')) return null; // a bank account's number: a transfer
    // "#6666", "12346666": not a last four, but one that is another account's may still mean it
    // The same for digit groups split by spaces, dashes or dots ("TO 55 55", "ACCT 55.55", "TO 5 5 5 5"); a "/" never joins.
    // A joined run that is a date-like number refuses only when another account owns it (the check is by owner).
    if ([...digitRuns(d.description).map(r => r.slice(-4)), ...joinedRuns(d.description)].filter(n => n !== own).some(n => owners.has(n) && only(n) !== key)) return null;
    return leftover(d.description, nameToks.get(key)).length ? null : key;
  };
  const target = (d: MatchTxn) => { if (!targets.has(d.id)) targets.set(d.id, findTarget(d)); return targets.get(d.id)!; };
  // Rule 5.
  const isOpen = (t: MatchTxn) => t.matchStatus === 'unmatched' || t.matchStatus === 'suggested';
  const near = (a: MatchTxn, b: MatchTxn) => Math.abs(dayDiff(a.postedDate, b.postedDate)) <= TRANSFER_DAYS;
  const pool = [...txns.filter(isOpen), ...(more.pending ?? [])];
  const oneToOne = (d: MatchTxn, c: MatchTxn) => {
    const credits = pool.filter(r => r.amountCents === -d.amountCents && r.accountId !== d.accountId && near(r, d));
    const debits = pool.filter(r => r.amountCents === -c.amountCents && !isCard(r.accountId) && r.accountId !== c.accountId && near(r, c));
    return credits.length === 1 && credits[0].id === c.id && debits.length === 1 && debits[0].id === d.id;
  };
  return transferCandidates(txns, accounts).filter(p => {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    if (!d || !c || noRule.has(d.id) || noRule.has(c.id) || !isOpen(d) || !isOpen(c)) return false;
    if (d.amountCents >= 0 || c.amountCents <= 0 || isCard(d.accountId) || !isCard(c.accountId)) return false;
    // Rule 2: the debit account's own number counts only when no other account or card has it.
    const mine = acct.get(d.accountId)?.last4;
    if (!cardSide(c) || !creditNumbersOk(c.description, mine && only(mine) === cardKey(d.accountId) ? mine : null)) return false;
    const key = cardKey(c.accountId);
    if (!(paysCards(d) && !namesOtherCard(d, key)) && (target(d) !== key || linkedElsewhere(d, key))) return false;
    return oneToOne(d, c);
  }).map(({ aId, bId, days }) => ({ aId, bId, days }));
}

/**
 * The card step (service.ts) links a cardPaymentPicks pair only while both rows are still open there: neither linked earlier
 * in this run (`ruled`), each offered nothing or only a transfer (any other offer, an order, a refund, a pair, is another
 * reading the owner must choose between), and neither a card credit whose payer is already linked as a card payment
 * (`cardSide`: its card_side flag, it would post twice).
 */
export function cardStepOpen(p: TransferPair, ruled: ReadonlySet<number>, sug: ReadonlyMap<number, { kind: string }>, cardSide: ReadonlySet<number>): boolean {
  const free = (id: number) => { const k = sug.get(id)?.kind; return k === undefined || k === 'transfer'; };
  return !ruled.has(p.aId) && !ruled.has(p.bId) && free(p.aId) && free(p.bId) && !cardSide.has(p.aId) && !cardSide.has(p.bId);
}

/** One row as the card step's rival check reads it: `open` rows are the ones it may link (runMatchingInner's txns). */
export type RivalRow = MatchTxn & { pending: boolean };
/**
 * Rows the card step never links but must count as rivals (cardPaymentPicks' `pending`): every pending row, and every posted
 * row kept out of matching (dated after its account closed, or taken as the posted copy of a linked pending row), each a
 * payment of that amount that may be real. A row is no rival only when it is an exact copy (same account, same amount, the same
 * text with digits kept, debitKey; postedCopies' dates) of another: a kept-out posted row that is a linked pending row's copy
 * (that payment is linked already), or a pending row whose posted copy is here and not such a copy (counted once, as the posted
 * row). A near copy ("ONLINE PMTS TO 5555"
 * beside "ONLINE PMTS") stays a rival, so the pair stays a suggestion.
 */
export function cardStepRivals(rows: RivalRow[], linkedPending: CopyRow[], openIds: ReadonlySet<number>): MatchTxn[] {
  const exact = (a: CopyRow, b: CopyRow) => { const k = debitKey(a.description); return k != null && k === debitKey(b.description); };
  const asCopy = (t: RivalRow): CopyRow => ({ id: t.id, accountId: t.accountId, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description });
  const posted = rows.filter(t => !t.pending), pending = rows.filter(t => t.pending);
  const linkedCopies = new Set(postedCopies(posted.filter(t => !openIds.has(t.id)).map(asCopy), linkedPending, exact).keys());
  const pendingCopies = new Set(postedCopies(posted.filter(t => !linkedCopies.has(t.id)).map(asCopy), pending.map(asCopy), exact).values());
  const strip = ({ pending: _p, ...t }: RivalRow): MatchTxn => t;
  return [...pending.filter(t => !pendingCopies.has(t.id)), ...posted.filter(t => !openIds.has(t.id) && !linkedCopies.has(t.id))].map(strip);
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
export function precedentPlan(open: MatchTxn[], history: PrecedentRow[], platforms: string[], namesOther?: (accountId: number, description: string) => boolean): PrecedentPlan {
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
    if (namesOther?.(t.accountId, t.description)) continue; // it names another account's or card's number: not a plain Personal row
    // Same text but another amount is another purchase: a precedent counts only within 10% of the row's amount or $5, whichever is more.
    const k = keyOf(t.accountId, t.amountCents, t.description), tol = Math.max(500, Math.round(Math.abs(t.amountCents) * 0.1));
    const ids = (prec.get(k) ?? []).filter(p => Math.abs(p.amountCents - t.amountCents) <= tol).map(p => p.id);
    if (bad.has(k) || ids.length === 0) continue;
    if (ids.length >= 2) plan.auto.push(t.id);
    else plan.suggest.set(t.id, ids[0]);
  }
  return plan;
}

/**
 * `orders`: what a person (not a buying group) still owes on each. A credit that names the person and is exactly that amount, from the
 * order's day to four months on, is the payment when it is the only such credit and that is the only such order.
 */
export function personPaymentPicks(open: MatchTxn[], orders: { id: number; paidBy: string; day: string; cents: number }[]): { txnId: number; orderId: number }[] {
  const fits = (t: MatchTxn, o: (typeof orders)[number]) => o.cents > 0 && t.amountCents === o.cents && t.postedDate >= o.day && t.postedDate <= addDays(o.day, 120)
    && ` ${normDesc(t.description)} `.includes(` ${normDesc(o.paidBy)} `);
  const pairs = orders.filter(o => normDesc(o.paidBy)).flatMap(o => open.filter(t => fits(t, o)).map(t => ({ txnId: t.id, orderId: o.id })));
  return pairs.filter(p => pairs.filter(x => x.txnId === p.txnId || x.orderId === p.orderId).length === 1);
}
