// Auto-fixes the matcher makes on its own (service.ts runMatchingInner), whether or not accounting.autoMatch is on. Each is a
// pure decision over plain data; the caller reads the rows, calls these, and writes the links.
//  - namedSwap: a charge names an order an amount-only pick took: swap the two links.
//  - nearNumberPick: a charge names an order number one or two digits off a tracker order.
//  - rewardsAutoPick: a rewards redemption with one answer.
//  - transferAutoPicks: a transfer between two bank accounts that is unique and known.
//  - cardPaymentPicks: a bank debit paying a card: same amount, same days, and the debit names the card.
//  - precedentPlan: Personal, like rows the user already marked Personal.

import { addDays } from '../dates.ts';
import {
  dayDiff, expectedChargeCents, inChargeWindow, orderCovered, orderNumberHit, remainingChargeCents, retailerHit, REWARDS_REDEMPTION,
  TRANSFER_DAYS, transferCandidates, type MatchAccount, type MatchOrder, type MatchTxn, type Suggestion, type TransferPair,
} from '../match.ts';
import { debitKey, hasOddDigits, readable } from './cardPayments.ts';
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
 * above (NOT_PAYMENT, NOT_PAYMENT_PAIRS).
 */
export const saysPayment = (description: string) => {
  const n = plain(description), w = n.split(' ');
  return w.some(x => PAY_WORDS.has(x) || x.endsWith('payment')) && !w.some(x => NOT_PAYMENT.has(x)) && !NOT_PAYMENT_PAIRS.some(p => ` ${n} `.includes(` ${p} `));
};
/** Words any payment debit or card name can carry, whoever it is: pay and transfer words, the channel, the account, references, connectors, card kinds. */
const GENERIC_DEBIT = new Set([
  'payment', 'payments', 'pymt', 'pymts', 'pmt', 'pmts', 'autopay', 'epay', 'pay', 'paymt', 'pmnt', 'bill', 'billpay',
  'transfer', 'xfer', 'trnsfr', 'tfr',
  'online', 'mobile', 'web', 'internet', 'phone', 'tel', 'telephone', 'electronic', 'elec', 'ach', 'eft', 'debit', 'dr',
  'recurring', 'sched', 'scheduled', 'onetime', 'one', 'time', 'banking',
  'account', 'acct', 'acc', 'chk', 'chkg', 'checking', 'card', 'crd', 'credit', 'cc',
  'to', 'from', 'for', 'in', 'of', 'the', 'via', 'by', 'on', 'your', 'thank', 'you', 'ending', 'end', 'last', 'no', 'nbr', 'num', 'number',
  'conf', 'confirmation', 'confirm', 'ref', 'reference', 'id', 'ppd', 'ccd', 'ctx', 'trace', 'des', 'co', 'coid', 'txn', 'trans', 'trn',
  'seq', 'sec', 'auth', 'iat', 'tran', 'check', 'and',
  'bank', 'visa', 'mastercard', 'rewards', 'business', 'store', 'reserve', 'preferred',
]);
const masked = (w: string) => /^x+$/.test(w);
/** A generic word, a mask ("XXXX"), or "payment" glued to one ("EPAYMENT", "ONLINEPAYMENT", "AUTOPAYMENT"). */
const genericWord = (w: string): boolean => GENERIC_DEBIT.has(w) || masked(w)
  || (w.endsWith('payment') && (w === 'epayment' || w === 'autopayment' || GENERIC_DEBIT.has(w.slice(0, -7))));
/**
 * What a bank row says about who it pays: its words beyond payment talk and reference codes ("BANK OF EXAMPLE PAYMENT ~ Tran:
 * ACHDW" -> example). With none left ("CHECK PAYMENT"), its whole text on that account, which no word can equal (the colon).
 */
function payeeWords(accountId: number, description: string): string[] {
  const text = plain(readable(description).replace(/\b(conf|id|tran)\s*[:#]\s*\S+/gi, ' '));
  const words = text.split(' ').filter(w => w.length > 2 && !genericWord(w));
  return words.length ? words : [`${accountId}:${text}`];
}

/**
 * Card payments: a bank debit and a card credit of the same amount, the debit up to 2 days before the credit or TRANSFER_DAYS after. Linked when the credit says payment and
 * the debit names that card: each of its payee words we know stands for that card, learned from the card's own names (`names`, by
 * card account) and from every bank debit the owner linked to a card by hand, whichever bank account it left; or it carries the
 * card's last four (one of another account is refused by transferCandidates). Payee-less text counts only while no link of it
 * went anywhere but a card. Two fits for either row, `pending` rows (never linked) included, stay a suggestion.
 */
export function cardPaymentPicks(
  txns: MatchTxn[], accounts: MatchAccount[], history: PastTransfer[], noRule: Set<number>, names: Map<number, string[]>, pending: MatchTxn[] = [],
): TransferPair[] {
  const card = (id: number | null) => (id == null ? null : cardOf(accounts, id));
  const known = new Map<string, Set<number | null>>(); // word -> the cards it stands for; null = something else
  const learn = (words: string[], to: number | null) => { for (const w of words) (known.get(w) ?? known.set(w, new Set()).get(w)!).add(to); };
  for (const [id, ns] of names) for (const n of ns) learn(payeeWords(id, n), card(id));
  for (const h of history) {
    if (card(h.debitAccountId) != null) continue;
    const to = card(h.creditAccountId), words = payeeWords(h.debitAccountId, h.debitDesc);
    if (to == null) learn(words.filter(w => w.includes(':')), null);
    else if (h.byHand) learn(words, to);
  }
  const namesCard = (d: MatchTxn, to: number) => {
    const sets = payeeWords(d.accountId, d.description).flatMap(w => known.get(w) ?? []);
    return sets.length > 0 && sets.every(s => s.has(to) && !s.has(null));
  };
  const rows = [...txns, ...pending], byId = new Map(rows.map(t => [t.id, t]));
  const fits = transferCandidates(rows, accounts).filter(p => {
    const d = byId.get(p.aId)!, c = byId.get(p.bId)!, to = card(c.accountId);
    return to != null && card(d.accountId) == null && d.postedDate >= addDays(c.postedDate, -2) && saysPayment(c.description) && !notCardPayment(d.description)
      && (namesCard(d, to) || namesAccount(d, accounts.find(a => a.id === c.accountId)));
  });
  const fixed = new Set([...noRule, ...pending.map(t => t.id)]);
  return fits.filter(p => !fixed.has(p.aId) && !fixed.has(p.bId) && fits.filter(q => q.aId === p.aId || q.bId === p.bId).length === 1)
    .map(({ aId, bId, days }) => ({ aId, bId, days }));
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
