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
  TRANSFER_DAYS, transferCandidates, type MatchAccount, type MatchOrder, type MatchTxn, type Suggestion, type TransferPair,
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

/**
 * A description carries the other account's last four. Not a number that reads as the date ("CHECKCARD 0302" in March) and
 * not a store or reference number ("#4444").
 */
function namesAccount(t: MatchTxn, other: MatchAccount | undefined): boolean {
  return !!other?.last4 && ((t.description.match(/(?<![\d#])\d{4}(?!\d)/g) ?? []) as string[]).some(n => n === other.last4 && !dateLike(n, t.postedDate));
}

/** Words that make a debit something other than a card payment whatever else it says: person-to-person, wallets, loans, insurance. */
const NOT_CARD_PAY = new Set([
  'zelle', 'venmo', 'paypal', 'cashapp', 'popmoney',
  'loan', 'loans', 'ln', 'mortgage', 'mtg', 'heloc', 'lease', 'leasing', 'lending', 'lender', 'finance', 'financial', 'fin',
  'insurance', 'insur', 'ins',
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
/** A description says payment: a pay word, or a word ending in "payment" ("EPAYMENT", "ONETIMEPAYMENT"). */
export const saysPayment = (description: string) => normDesc(description).split(' ').some(w => PAY_WORDS.has(w) || w.endsWith('payment'));
const TRANSFER_WORDS = new Set(['transfer', 'xfer', 'trnsfr', 'tfr']);
const saysTransfer = (description: string) => normDesc(description).split(' ').some(w => TRANSFER_WORDS.has(w));

/**
 * Card payments the unique-and-known step cannot settle: a debit on a bank account paying a credit on a card account whose
 * description says payment. `txns` are the open rows; `names`: each card account's names (its bank name, its card's name);
 * `cardNames`: every card's name by card id, those with no account here included, so a word two cards share is no one's own.
 * A pair links only when it is known and is the only known candidate of both rows, and the debit has no candidate on a bank
 * account (it could be a plain transfer). Known, from evidence about the debit or the pair, never the credit's text alone:
 *  - the debit says payment or transfer and names the card account by its last four (not a date, not "#4444");
 *  - the card names the bank account by its last four, and the debit says payment;
 *  - the debit says payment and carries every word of one of this card's names ("NIMBUS GOLD", not "GOLD" alone), one of
 *    them a word no other card's names have ("BILT", not "AMEX" when there are two Amex cards), and no such word of another card;
 *  - the user linked a debit with this same text before, from any bank account, and only ever to this card.
 * The first three never count for a person-to-person, wallet, loan or insurance debit ("ZELLE PAYMENT", "ZEPHYR AUTO LOAN PMT").
 * This is the only place a payment to a card links on its own: transferAutoPicks leaves them all here.
 */
export function cardPaymentPicks(txns: MatchTxn[], accounts: MatchAccount[], history: PastTransfer[], noRule: Set<number>, names: Map<number, string[]>, cardNames: Map<number, string> = new Map()): TransferPair[] {
  const byId = new Map(txns.map(t => [t.id, t]));
  const acct = new Map(accounts.map(a => [a.id, a]));
  const isCard = (id: number) => acct.get(id)?.creditCardId != null;
  // Two accounts on one credit card are one card.
  const cardKey = (id: number) => { const c = acct.get(id)?.creditCardId; return c != null ? `card:${c}` : `acct:${id}`; };
  // Each card's names, as word sets: its accounts' names and its own name, every card of the user's included.
  const nameSets = new Map<string, Set<string>[]>();
  const addName = (k: string, n: string) => { const w = nameWords([n]); if (w.size) (nameSets.get(k) ?? nameSets.set(k, []).get(k)!).push(w); };
  for (const [id, ns] of names) if (isCard(id)) for (const n of ns) addName(cardKey(id), n);
  for (const [cid, n] of cardNames) addName(`card:${cid}`, n);
  const words = new Map([...nameSets].map(([k, sets]) => [k, new Set(sets.flatMap(w => [...w]))]));
  const own = new Map([...words].map(([k, w]) => [k, new Set([...w].filter(x => ![...words].some(([k2, w2]) => k2 !== k && w2.has(x))))]));
  // Per card, a name that is a strict subset of another of its names whose extra words are the issuer's, ones another card has
  // too ("Gold Card" next to "Nimbus Gold": "gold" alone is a tier, not the card), is no name of its own.
  const shared = (k: string, x: string) => [...words].some(([k2, w2]) => k2 !== k && w2.has(x));
  for (const [k, sets] of nameSets) nameSets.set(k, sets.filter(w => !sets.some(o => o.size > w.size && [...w].every(x => o.has(x)) && [...o].some(x => !w.has(x) && shared(k, x)))));
  // "FROM ACCOUNT ENDING IN 2222": the card credit names the bank account whether or not it says payment.
  const endingIn = (c: MatchTxn, bank: MatchAccount | undefined) => /\bfrom\s+(?:\w+\s+)?account\s+ending\s+in\b/i.test(c.description) && namesAccount(c, bank);
  const creditOk = (d: MatchTxn, c: MatchTxn) => saysPayment(c.description) || (!notCardPayment(d.description) && endingIn(c, acct.get(d.accountId)));
  // 'strong': the debit names the card. 'weak': the card names the bank, or learned text.
  const known = (d: MatchTxn, c: MatchTxn): 'strong' | 'weak' | false => {
    if (!isCard(c.accountId) || isCard(d.accountId) || !creditOk(d, c)) return false;
    const dn = normDesc(d.description), toks = new Set(dn.split(' ')), key = cardKey(c.accountId);
    let weak = false;
    if (!notCardPayment(d.description)) {
      const pays = saysPayment(d.description);
      if ((pays || saysTransfer(d.description)) && namesAccount(d, acct.get(c.accountId))) return 'strong';
      const hasOwn = (k: string) => [...(own.get(k) ?? [])].some(w => toks.has(w));
      const fullName = (nameSets.get(key) ?? []).some(w => [...w].every(x => toks.has(x)));
      if (pays && fullName && hasOwn(key) && ![...own.keys()].some(k => k !== key && hasOwn(k))) return 'strong';
      if ((pays && namesAccount(c, acct.get(d.accountId))) || endingIn(c, acct.get(d.accountId))) weak = true;
    }
    if (!weak && /[a-z]{3}/.test(dn)) {
      // a 4-digit number that is not a date and not this card's last four names some other account
      const last4 = acct.get(c.accountId)?.last4;
      const other = ((d.description.match(/(?<![\d#])\d{4}(?!\d)/g) ?? []) as string[]).some(n => n !== last4 && !dateLike(n, d.postedDate));
      const to = new Set(history.filter(h => !isCard(h.debitAccountId) && normDesc(h.debitDesc) === dn).map(h => cardKey(h.creditAccountId)));
      if (!other && to.size === 1 && to.has(key)) weak = true;
    }
    return weak ? 'weak' : false;
  };
  const cands = transferCandidates(txns, accounts);
  const kn = new Map<number, number>(), isKnown = new Map<string, boolean>(), toBank = new Set<number>();
  for (const p of cands) {
    const d = byId.get(p.aId), c = byId.get(p.bId);
    let k = !!d && !!c && known(d, c) !== false;
    if (k && known(d!, c!) === 'weak') {
      // weak evidence counts only when no other card has a payment credit that could be this debit's
      k = !cands.some(q => q.aId === p.aId && q.bId !== p.bId && (() => { const c2 = byId.get(q.bId); return !!c2 && isCard(c2.accountId) && cardKey(c2.accountId) !== cardKey(c!.accountId) && creditOk(d!, c2); })());
    }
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
