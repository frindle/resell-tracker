// Matching suggestions for bank transactions. Pure functions: no database, no journal posting.
// Accepting a suggestion writes BankMatch links (bank/service.ts); posting from those links is bankPostings.ts.
//
// Order (docs: Resell P3 Matching Spec, "Matching, in order"): 1. transfers between the user's own accounts,
// 2. card charges to orders (1:1, then split shipments N:1; a charge pays at most one order, and an order may be paid
//    by several charges over time),
// 3. refunds to returns, then same-card charge-and-refund pairs.
// A card payment made from a bank account is a transfer, never an expense, so rule 1 runs first and claims it.
// 5. cashback credits on a card (open card-cashback / Amex-offer receivables), 8. user rules (matchRules, run by the caller
// on what is left; portal-cashback rules then go through suggestPortalCashback).
// 4. deposits to payouts (bank credits on a mapped non-card account) run before cashback.

import { isMove, moveRefusal } from './bank/moves.ts';

export type MatchTxn = {
  id: number;
  accountId: number;
  postedDate: string; // YYYY-MM-DD
  amountCents: number; // signed from the account holder's view
  description: string;
  matchStatus: string; // unmatched | suggested | matched | ignored
};

export type MatchAccount = {
  id: number;
  last4: string | null;
  creditCardId: number | null;
};

export type MatchOrder = {
  id: number;
  platform: string;
  orderNumber: string | null;
  orderDate: string; // YYYY-MM-DD (Los Angeles)
  cardId: number | null;
  cost: number; // dollars, as stored
  shippingCost: number;
  insuranceCost: number;
  taxAmount: number | null;
  subtotalAmount: number | null;
  cancelled: boolean;
  /** Charges already linked to this order (cents). An order can be paid in parts; it is offered until these reach its amount. */
  linkedCents?: number;
  /** The order's notes carry a "PayPal: paid with" line: it was paid through PayPal. */
  paypal?: boolean;
  /** YYYY-MM-DD (Los Angeles) of the earliest shipping email for the order's tracking numbers; absent when unknown. */
  shipDay?: string | null;
  /**
   * YYYY-MM-DD (Los Angeles) the order was placed, for telling twins apart. `orderDate` comes from formatOrderDateIso,
   * which reads the server's zone (UTC in the container), so two identical orders placed the same Los Angeles evening
   * can land on different `orderDate` days. Absent: `orderDate` is used.
   */
  day?: string;
  /** `cost` is the total the shop charged (an Amazon or Walmart order read from its order page): the charge is exactly cost. */
  costIsTotal?: boolean;
};

/** A return with status 'refunded', for refund matching. */
export type MatchReturn = {
  id: number;
  orderId: number;
  cardId: number | null;
  refundCents: number;
  refundedDate: string | null; // YYYY-MM-DD
  /** Credits already linked to this return (cents). A refund can arrive in parts. */
  linkedCents?: number;
};

export type CardLastFours = Map<number, Set<string>>; // CreditCard.id -> all last4s (CreditCard.last4 + CreditCardLastFour)

export const TRANSFER_DAYS = 5;
export const CHARGE_MIN_DAYS = 0;
/** Charges to orders: 0-7 days after the order date, for one charge or a split shipment alike. */
export const CHARGE_MAX_DAYS = 7;
/** A late charge (an order that shipped late) is offered up to this many days after the order, exact amount and shop only. */
export const LATE_CHARGE_MAX_DAYS = 21;
/** Highest US combined sales tax rate we allow when an order's tax is unknown (a bit over the 10.25% LA-area rate). */
export const TAX_WINDOW_RATE = 0.115;
/** Split shipments: more than 8 candidate charges goes to the inbox. */
export const SPLIT_MAX_CHARGES = 8;
/** Split shipments: more combinations than this that fit is a guess, not a match; the rows stay in the inbox. */
export const SPLIT_MAX_OPTIONS = 3;
export const REFUND_MAX_DAYS = 10;
export const PAIR_DAYS = 30;

export function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

const open = (t: MatchTxn) => t.matchStatus === 'unmatched' || t.matchStatus === 'suggested';
const cents = (d: number) => Math.round(d * 100 + (d < 0 ? -1e-9 : 1e-9));

// ---- Rule 1: transfers ----

export type TransferPair = { aId: number; bId: number; days: number };

/**
 * Pairs of open transactions in two different accounts with the same amount, opposite signs, posted within 5 days.
 * A debit on a card account is a purchase, never a transfer: a card only takes part as the credit (a payment to it).
 * Otherwise a charge for an order and the buyer's payout for it (same amount, days apart) pair up.
 * A row whose description names one of the other accounts by its last four ("To Savings 2022") pairs only with that
 * account, and such pairs go first. Then the closest dates win, ties go to the lower ids.
 */
export function suggestTransfers(txns: MatchTxn[], accounts: MatchAccount[] = []): TransferPair[] {
  return transferPicks(txns, accounts).pairs;
}

/**
 * The suggested transfers that are unique both ways: neither row had any other candidate partner (same amount, opposite sign,
 * another account, within TRANSFER_DAYS, the last-four naming constraint), so there is nothing to choose. Same pairs as suggestTransfers.
 */
export function uniqueTransferPairs(txns: MatchTxn[], accounts: MatchAccount[] = []): TransferPair[] {
  const { pairs, partners } = transferPicks(txns, accounts);
  return pairs.filter(p => partners.get(p.aId) === 1 && partners.get(p.bId) === 1);
}

/**
 * Every candidate transfer pair before any choice: open rows in two different accounts, same amount, opposite signs, within
 * TRANSFER_DAYS, no card debit, the last-four naming constraint kept. `hits`: how many of the two descriptions name an account.
 */
export function transferCandidates(txns: MatchTxn[], accounts: MatchAccount[] = []): (TransferPair & { hits: number })[] {
  const cards = new Set(accounts.filter(a => a.creditCardId != null).map(a => a.id));
  const byLast4 = new Map<string, number[]>();
  for (const a of accounts) if (a.last4 && /^\d{4}$/.test(a.last4)) (byLast4.get(a.last4) ?? byLast4.set(a.last4, []).get(a.last4)!).push(a.id);
  /** The other accounts a description names by last four. */
  const named = (t: MatchTxn) => new Set((t.description.match(/(?<!\d)\d{4}(?!\d)/g) ?? []).flatMap(d => byLast4.get(d) ?? []).filter(id => id !== t.accountId));
  const cand = txns.filter(t => open(t) && t.amountCents !== 0 && !(t.amountCents < 0 && cards.has(t.accountId)));
  const names = new Map(cand.map(t => [t.id, named(t)]));
  const byAbs = new Map<number, MatchTxn[]>();
  for (const t of cand) {
    const k = Math.abs(t.amountCents);
    (byAbs.get(k) ?? byAbs.set(k, []).get(k)!).push(t);
  }
  const all: (TransferPair & { hits: number })[] = [];
  for (const group of byAbs.values()) {
    const neg = group.filter(t => t.amountCents < 0);
    const pos = group.filter(t => t.amountCents > 0);
    for (const n of neg) for (const p of pos) {
      if (n.accountId === p.accountId) continue;
      const nn = names.get(n.id)!, pn = names.get(p.id)!;
      if ((nn.size && !nn.has(p.accountId)) || (pn.size && !pn.has(n.accountId))) continue;
      const days = Math.abs(dayDiff(n.postedDate, p.postedDate));
      if (days <= TRANSFER_DAYS) all.push({ aId: n.id, bId: p.id, days, hits: (nn.size ? 1 : 0) + (pn.size ? 1 : 0) });
    }
  }
  return all;
}

function transferPicks(txns: MatchTxn[], accounts: MatchAccount[]): { pairs: TransferPair[]; partners: Map<number, number> } {
  const all = transferCandidates(txns, accounts);
  const partners = new Map<number, number>(); // row id -> how many candidate partners it had
  for (const p of all) for (const id of [p.aId, p.bId]) partners.set(id, (partners.get(id) ?? 0) + 1);
  all.sort((x, y) => y.hits - x.hits || x.days - y.days || Math.min(x.aId, x.bId) - Math.min(y.aId, y.bId) || x.aId - y.aId || x.bId - y.bId);
  const used = new Set<number>();
  const out: TransferPair[] = [];
  for (const p of all) {
    if (used.has(p.aId) || used.has(p.bId)) continue;
    used.add(p.aId); used.add(p.bId);
    out.push({ aId: p.aId, bId: p.bId, days: p.days });
  }
  return { pairs: out, partners };
}

// ---- Rule 2: card charge -> order ----

export type ChargeCandidate = { orderId: number; exact: boolean };
export type ChargeSuggestion = {
  txnId: number; candidates: ChargeCandidate[];
  /** Set when pairTwins narrowed this charge to one of a set of interchangeable orders. */ twin?: boolean;
};

const RETAILER_WORDS: Record<string, RegExp> = {
  amazon: /amzn|amazon/i,
  walmart: /wal[\s-]?mart|wmt/i,
  costco: /costco/i,
  'best buy': /best\s?buy|bestbuy/i,
  target: /\btarget\b/i,
};

export function retailerHit(platform: string, description: string): boolean {
  const p = platform.toLowerCase();
  for (const [k, re] of Object.entries(RETAILER_WORDS)) if (p.includes(k)) return re.test(description);
  const w = p.replace(/[^a-z0-9]+/g, ' ').trim();
  if (w.length >= 3 && description.toLowerCase().includes(w)) return true;
  // "Sam's Club" vs "SAMSCLUB #4708": the letters and digits alone
  const c = p.replace(/[^a-z0-9]+/g, '');
  return c.length >= 4 && description.toLowerCase().replace(/[^a-z0-9]+/g, '').includes(c);
}

/** The description names a known shop (Amazon, Costco, ...) that is not this order's: never this order's charge. */
export function namesOtherShop(platform: string, description: string): boolean {
  return retailerHit2(description) != null && !retailerHit(platform, description);
}

/** Walmart's card descriptor cuts the 15-digit order number to its first 13 ("WALMART2000154694866BENTONVILLE AR"). */
const ORDER_PREFIX_MIN_DIGITS = 12;

/**
 * The description carries this order's number: all its digits, or a run of 12+ digits the number starts with
 * (a descriptor that cuts it short).
 */
export function orderNumberHit(orderNumber: string | null, description: string): boolean {
  if (!orderNumber) return false;
  const digits = orderNumber.replace(/\D/g, '');
  if (digits.length < 6) return false;
  if (description.replace(/\D/g, '').includes(digits) || description.includes(orderNumber)) return true;
  return (description.match(/\d+/g) ?? []).some(run => run.length >= ORDER_PREFIX_MIN_DIGITS && run.length < digits.length && digits.startsWith(run));
}

/** The 12+ digit runs in a description numbered like this order (the same first 4 digits): order numbers of its shop. */
export function orderNumberRuns(orderNumber: string | null, description: string): string[] {
  const digits = (orderNumber ?? '').replace(/\D/g, '');
  if (digits.length < ORDER_PREFIX_MIN_DIGITS) return [];
  return (description.match(/\d+/g) ?? []).filter(run => run.length >= ORDER_PREFIX_MIN_DIGITS && run.startsWith(digits.slice(0, 4)));
}

/**
 * The description names another order of this order's shop: it is the shop's charge and carries an order number in the same
 * numbering that is not this order's. Walmart's descriptor names its order ("WALMART200015835557214"), and orders placed the
 * same week share their first 12 digits, so a charge naming one order is never put on a neighbour that only shares the amount.
 */
export function namesOtherOrder(orderNumber: string | null, platform: string, description: string): boolean {
  return retailerHit(platform, description) && orderNumberRuns(orderNumber, description).length > 0 && !orderNumberHit(orderNumber, description);
}

/** The order's notes carry the line lib/paypalApply.ts writes for a PayPal payment. */
export function notesShowPayPal(notes: string | null | undefined): boolean {
  return /^PayPal: paid\b/im.test(String(notes ?? ''));
}

/** The bank's description marks the charge as made through PayPal ("PAYPAL *SHOP"). */
export function descriptionIsPayPal(description: string): boolean {
  return /\bpaypal\b/i.test(description);
}

/** Two orders nothing can tell apart: same shop, day, card, amount still to be charged and PayPal status. */
function interchangeable(a: MatchOrder, b: MatchOrder): boolean {
  const ea = remainingChargeCents(a), eb = remainingChargeCents(b);
  return a.platform.trim().toLowerCase() === b.platform.trim().toLowerCase() && (a.day ?? a.orderDate) === (b.day ?? b.orderDate) && a.cardId === b.cardId
    && ea.min === eb.min && ea.max === eb.max && ea.exact === eb.exact && !!a.paypal === !!b.paypal
    && (a.shipDay ?? null) === (b.shipDay ?? null);
}

/**
 * The amounts (cents) this order's card charge can be. When both subtotal and tax are known the charge is subtotal+tax
 * (+ shipping and insurance), exactly. Otherwise `cost` may or may not already include tax (the Amazon/Walmart importers
 * include it, CSV imports and some manual entries don't), so the charge is anywhere from cost to cost plus
 * TAX_WINDOW_RATE of it.
 */
export function expectedChargeCents(o: MatchOrder): { min: number; max: number; exact: boolean } {
  const extras = cents(o.shippingCost) + cents(o.insuranceCost);
  if (o.subtotalAmount != null && o.taxAmount != null) {
    const v = cents(o.subtotalAmount) + cents(o.taxAmount) + extras;
    return { min: v, max: v, exact: true };
  }
  const base = cents(o.cost) + extras;
  if (o.costIsTotal) return { min: base, max: base, exact: true };
  return { min: base, max: base + Math.round(base * TAX_WINDOW_RATE), exact: false };
}

/**
 * The order's cost is the total the shop charged: an Amazon or Walmart order read from its own order page, whose
 * importer stores the page's grand total (tax included) as cost. Every such order linked so far was charged exactly that.
 */
export function costIsChargeTotal(platform: string, sourceUrl: string | null | undefined): boolean {
  const p = platform.trim().toLowerCase();
  const u = String(sourceUrl ?? '');
  if (p === 'amazon') return /^https:\/\/(?:www\.)?amazon\.com\/(?:gp\/your-account|your-orders)\/order-details\b/.test(u);
  if (p === 'walmart') return /^https:\/\/(?:www\.)?walmart\.com\/orders\/\d+/.test(u);
  return false;
}

/** True when some card is tied to this account ("@acct:<id>" in the card last-4 sets, lib/books/cardTies.ts). */
function hasTie(a: MatchAccount, cardLastFours: CardLastFours): boolean {
  for (const v of cardLastFours.values()) if (v.has(`@acct:${a.id}`)) return true;
  return false;
}

function sameCard(a: MatchAccount, cardId: number, cardLastFours: CardLastFours): boolean {
  // "@acct:<id>" is a learned tie: the card has no account of its own and this account pays it (lib/books/cardTies.ts).
  return a.creditCardId === cardId || (a.last4 != null && (cardLastFours.get(cardId)?.has(a.last4) ?? false)) || (cardLastFours.get(cardId)?.has(`@acct:${a.id}`) ?? false);
}

/** What is still to be charged for this order: its expected amount less the charges already linked to it. */
export function remainingChargeCents(o: MatchOrder): { min: number; max: number; exact: boolean } {
  const e = expectedChargeCents(o);
  const linked = o.linkedCents ?? 0;
  return { min: e.min - linked, max: e.max - linked, exact: e.exact };
}

/** Paid in full by linked charges: no more charges are offered for it. */
export function orderCovered(o: MatchOrder): boolean {
  return (o.linkedCents ?? 0) >= expectedChargeCents(o).min;
}

/** Is this charge close enough to the order? 0-7 days after the order's day (its Los Angeles day when known). */
export function inChargeWindow(o: MatchOrder, t: Pick<MatchTxn, 'postedDate'>): boolean {
  const d = dayDiff(o.day ?? o.orderDate, t.postedDate);
  return d >= CHARGE_MIN_DAYS && d <= CHARGE_MAX_DAYS;
}

/**
 * For each open charge (negative amount) on an account tied to a card: the orders on that card, dated 0-7 days before
 * the posting, whose amount still to be charged fits (an order paid in part offers only what is left). One candidate or several are both reported (the caller marks the transaction
 * 'suggested' and lists them). An order number or retailer name in the description narrows several candidates when it
 * singles out some of them. Orders in `takenOrderIds` (already matched) are skipped.
 */
export function suggestCharges(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours, takenOrderIds: Set<number> = new Set(),
  /** Filled with the charges an order fitted by amount but was left out for, because the description names another order. */
  namedOther?: Map<number, MatchOrder>,
): ChargeSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const out: ChargeSuggestion[] = [];
  const ordersOf = new Map<number, MatchOrder[]>();
  for (const t of txns) {
    if (!open(t) || t.amountCents >= 0) continue;
    const a = acct.get(t.accountId);
    if (!a || (a.creditCardId == null && !a.last4 && !hasTie(a, cardLastFours))) continue;
    const charge = -t.amountCents;
    let found: (ChargeCandidate & { o: MatchOrder })[] = [];
    for (const o of orders) {
      if (o.cancelled || o.cardId == null || takenOrderIds.has(o.id) || orderCovered(o)) continue;
      if (!sameCard(a, o.cardId, cardLastFours)) continue;
      if (!inChargeWindow(o, t)) continue;
      if (namesOtherShop(o.platform, t.description)) continue;
      const e = remainingChargeCents(o);
      // A descriptor naming this order's number is its charge even when short of the total: a multi-unit order is charged per shipment.
      const part = charge < e.min && charge > 0 && orderNumberHit(o.orderNumber, t.description);
      if ((charge < e.min && !part) || charge > e.max) continue;
      if (namesOtherOrder(o.orderNumber, o.platform, t.description)) { namedOther?.set(t.id, o); continue; }
      found.push({ orderId: o.id, exact: !part && (e.exact || charge === e.min), o });
    }
    if (found.length === 0) continue;
    if (found.length > 1) {
      const byNum = found.filter(f => orderNumberHit(f.o.orderNumber, t.description));
      if (byNum.length > 0) found = byNum;
      else {
        const byShop = found.filter(f => retailerHit(f.o.platform, t.description));
        if (byShop.length > 0) found = byShop;
      }
    }
    if (found.length > 1) {
      // Payment method: a PayPal charge goes to orders noted as paid through PayPal, any other charge to those not noted.
      const pp = descriptionIsPayPal(t.description);
      const byMethod = found.filter(f => !!f.o.paypal === pp);
      if (byMethod.length > 0) found = byMethod;
    }
    if (found.length > 1 && found.some(f => f.o.shipDay)) {
      // Some shops charge when the order ships: prefer the orders that shipped 0-2 days before the posting.
      const shipped = found.filter(f => f.o.shipDay && dayDiff(f.o.shipDay, t.postedDate) >= 0 && dayDiff(f.o.shipDay, t.postedDate) <= 2);
      if (shipped.length > 0) found = shipped;
    }
    found.sort((x, y) => Number(y.exact) - Number(x.exact) || x.orderId - y.orderId);
    out.push({ txnId: t.id, candidates: found.map(f => ({ orderId: f.orderId, exact: f.exact })) });
    ordersOf.set(t.id, found.map(f => f.o));
  }
  return pairTwins(out, txns, ordersOf);
}

/**
 * Charges with no order in the usual window: an order that shipped late is charged late (Amazon charges when it
 * ships). Offered only when the order's amount is known exactly and matches to the cent, the shop's name is in the
 * description, and the order is 8-21 days older than the charge. Runs after every other charge pass, so it only sees
 * charges nothing else claimed, and skips orders already offered elsewhere. Never auto-accepted.
 */
export function suggestLateCharges(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours, skipOrderIds: Set<number> = new Set(),
): ChargeSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const out: ChargeSuggestion[] = [];
  for (const t of txns) {
    if (!open(t) || t.amountCents >= 0) continue;
    const a = acct.get(t.accountId);
    if (!a || (a.creditCardId == null && !a.last4)) continue;
    const charge = -t.amountCents;
    const hits = orders.filter(o => {
      if (o.cancelled || o.cardId == null || skipOrderIds.has(o.id) || orderCovered(o)) return false;
      if (!sameCard(a, o.cardId, cardLastFours)) return false;
      const d = dayDiff(o.day ?? o.orderDate, t.postedDate);
      if (d <= CHARGE_MAX_DAYS || d > LATE_CHARGE_MAX_DAYS) return false;
      const e = remainingChargeCents(o);
      return e.exact && charge === e.min && retailerHit(o.platform, t.description) && !namesOtherOrder(o.orderNumber, o.platform, t.description);
    }).sort((x, y) => x.id - y.id);
    if (hits.length) out.push({ txnId: t.id, candidates: hits.map(o => ({ orderId: o.id, exact: true })) });
  }
  return out;
}

/** A receipt photo on an order: the TOTAL its OCR read (lib/receiptParse.ts) and the purchase day it shows, if read. */
export type MatchReceipt = { orderId: number; totalCents: number; date: string | null };
export type StrayReceipt = { warehouse: string; day: string; totalCents: number; gifts: { name: string; cents: number }[] };

/** A charge that is a whole receipt: `orderCents` to the order, `personalCents` (the rest of the trip) Personal. */
export type ReceiptSplit = { txnId: number; orderId: number; orderCents: number; personalCents: number; certain: boolean; from: 'total' | 'warehouse'; bare?: true };

/** A Costco warehouse receipt number: 21, warehouse (4), register (3), transaction (4), YYMMDD, HHMM. */
export function costcoReceiptNumber(orderNumber: string | null | undefined): { warehouse: string; day: string } | null {
  const m = String(orderNumber ?? '').match(/^21(\d{4})\d{7}(\d{2})(\d{2})(\d{2})\d{4}$/);
  return m ? { warehouse: m[1], day: `20${m[2]}-${m[3]}-${m[4]}` } : null;
}

/** The warehouse number on a Costco charge: "COSTCO WHSE #1320", "COSTCO WHSE#1320". */
export function costcoWarehouseOf(description: string): string | null {
  return description.match(/\bcostco\s+whse\s*#?\s*(\d{4})\b/i)?.[1] ?? null;
}

/** A charge that names only the shop: "Costco", "COSTCO WHOLESALE" (no warehouse number, not gas or the website). */
export function isBareCostco(description: string): boolean {
  return /^\s*costco(\s+wholesale)?\s*$/i.test(description);
}

/** Days a warehouse charge posts after its receipt when no TOTAL was read (they post the next day). */
export const WAREHOUSE_CHARGE_MAX_DAYS = 3;

/**
 * Charges that are a whole store receipt: the order's items and whatever else was bought on the same trip (a Costco
 * warehouse receipt has the gift cards beside the groceries). The order takes what is still to be charged for it; the
 * charge must be more than the order could be with tax (else it is the order alone). The rest is Personal.
 *  - 'total': the charge is to the cent the TOTAL read off one of the order's receipt photos, on the order's card, the
 *    shop's name is in the description, and it posted 0-7 days after the receipt. `certain` when the row fits that one
 *    order and no other open row fits its receipt: it then links without asking.
 *  - 'warehouse': no TOTAL was read. A "COSTCO WHSE #NNNN" charge from the warehouse in the order's receipt number, on
 *    its card, 0-3 days after the receipt's day. `certain` on the same one-to-one terms; the caller still waits until no
 *    other charge can post for that trip. A bare name (below) is never certain.
 *    A charge whose description is only "Costco" (isBareCostco) fits a receipt from any warehouse, same card and window.
 * Orders in `takenOrderIds` are skipped; a row gets one order, the nearest in days, then the lowest id.
 */
export function suggestReceiptCharges(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], receipts: MatchReceipt[], cardLastFours: CardLastFours,
  takenOrderIds: Set<number> = new Set(), from: 'total' | 'warehouse' = 'total',
): ReceiptSplit[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const byId = new Map(orders.map(o => [o.id, o]));
  const usable = (o: MatchOrder | undefined): o is MatchOrder => !!o && !o.cancelled && o.cardId != null && !takenOrderIds.has(o.id) && !orderCovered(o);
  const receiptDay = (o: MatchOrder) => costcoReceiptNumber(o.orderNumber)?.day ?? o.day ?? o.orderDate;
  const fits: { t: MatchTxn; o: MatchOrder; part: number; d: number; bare: boolean }[] = [];
  for (const t of txns) {
    if (!open(t) || t.amountCents >= 0) continue;
    const a = acct.get(t.accountId);
    if (!a || (a.creditCardId == null && !a.last4)) continue;
    const charge = -t.amountCents;
    const seen = new Set<number>();
    const bare = from === 'warehouse' && !costcoWarehouseOf(t.description);
    const consider = (o: MatchOrder, day: string, maxDays: number) => {
      if (seen.has(o.id) || !sameCard(a, o.cardId!, cardLastFours)) return;
      const d = dayDiff(day, t.postedDate);
      if (d < 0 || d > maxDays) return;
      // Within the order's own window (cost to cost plus tax) the charge is the order alone: 2a's, not a split.
      const rem = remainingChargeCents(o), part = rem.min;
      if (part <= 0 || charge <= rem.max) return;
      seen.add(o.id);
      fits.push({ t, o, part, d, bare });
    };
    if (from === 'total') {
      for (const r of receipts) {
        const o = byId.get(r.orderId);
        if (r.totalCents !== charge || !usable(o) || !retailerHit(o.platform, t.description)) continue;
        consider(o, r.date ?? receiptDay(o), CHARGE_MAX_DAYS);
      }
    } else {
      const wh = costcoWarehouseOf(t.description);
      // A bare "Costco" row has no warehouse: any open Costco warehouse receipt on the same card in the window fits.
      if (!wh && !isBareCostco(t.description)) continue;
      for (const o of orders) {
        const rc = costcoReceiptNumber(o.orderNumber);
        if (rc && (!wh || rc.warehouse === wh) && usable(o)) consider(o, rc.day, WAREHOUSE_CHARGE_MAX_DAYS);
      }
    }
  }
  const rowsOf = new Map<number, number>(), ordersOf = new Map<number, number>();
  for (const f of fits) {
    ordersOf.set(f.t.id, (ordersOf.get(f.t.id) ?? 0) + 1);
    rowsOf.set(f.o.id, (rowsOf.get(f.o.id) ?? 0) + 1);
  }
  const out: ReceiptSplit[] = [];
  const done = new Set<number>();
  for (const f of [...fits].sort((x, y) => x.t.id - y.t.id || x.d - y.d || x.o.id - y.o.id)) {
    if (done.has(f.t.id)) continue;
    // A bare row has no warehouse to tie it to a receipt: offer it only when the fit is unique both ways.
    if (f.bare && (ordersOf.get(f.t.id) !== 1 || rowsOf.get(f.o.id) !== 1)) continue;
    done.add(f.t.id);
    const charge = -f.t.amountCents;
    out.push({
      txnId: f.t.id, orderId: f.o.id, orderCents: f.part, personalCents: charge - f.part, from,
      certain: !f.bare && ordersOf.get(f.t.id) === 1 && rowsOf.get(f.o.id) === 1,
      ...(f.bare ? { bare: true as const } : {}),
    });
  }
  return out;
}

/**
 * N open charges (same amount, same day) left with the same N interchangeable candidate orders cannot be told apart by
 * anything, and the books come out the same whichever pays which. Pair them one-to-one, charge id with order id both
 * ascending, so each charge is offered one order and can be accepted.
 */
function pairTwins(out: ChargeSuggestion[], txns: MatchTxn[], ordersOf: Map<number, MatchOrder[]>): ChargeSuggestion[] {
  const byTxn = new Map(txns.map(t => [t.id, t]));
  const groups = new Map<string, ChargeSuggestion[]>();
  for (const s of out) {
    if (s.candidates.length < 2) continue;
    const t = byTxn.get(s.txnId)!;
    const key = `${t.amountCents}|${s.candidates.map(c => c.orderId).sort((a, b) => a - b).join(',')}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  for (const sugs of groups.values()) {
    const orders = ordersOf.get(sugs[0].txnId)!;
    if (sugs.length !== orders.length || !orders.every(o => interchangeable(o, orders[0]))) continue;
    const ids = sugs.map(s => s.txnId).sort((a, b) => a - b);
    const oids = orders.map(o => o.id).sort((a, b) => a - b);
    for (const s of sugs) {
      const orderId = oids[ids.indexOf(s.txnId)];
      s.candidates = [s.candidates.find(c => c.orderId === orderId)!];
      s.twin = true;
    }
  }
  return out;
}

/**
 * Twin pairs (and a lone charge that fits exactly one order, `single`) safe to accept without a person: the set is CLOSED. Its N charges and N orders were paired by pairTwins
 * (identical orders: shop, day, card, amount left, PayPal status, ship day), every order has its full amount open and none
 * is linked or cancelled, and nothing else could be paid by these charges or could pay for these orders: no other open
 * charge of that amount on the card from that shop in the window, no other order (open or cancelled) of that shop on
 * that card in the window that the amount fits.
 */
export function closedTwinPairs(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours, takenOrderIds: Set<number> = new Set(),
): { txnId: number; orderId: number; single?: true }[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const byId = new Map(orders.map(o => [o.id, o]));
  // A twin (paired to one of N identical orders) or a charge that fits exactly one order, in the usual window or late.
  const normal = suggestCharges(txns, accounts, orders, cardLastFours, takenOrderIds);
  const offered = new Set(normal.flatMap(s => s.candidates.map(c => c.orderId)));
  const late = suggestLateCharges(txns.filter(t => !normal.some(s => s.txnId === t.id)), accounts, orders, cardLastFours, new Set([...takenOrderIds, ...offered]));
  const sugs = [...normal, ...late].filter(s => s.twin || (s.candidates.length === 1 && s.candidates[0].exact));
  const groups = new Map<string, ChargeSuggestion[]>();
  for (const s of sugs) {
    const t = txns.find(x => x.id === s.txnId)!;
    // Card, shop and order day too: two twin sets that only share an amount stay apart (posting days may differ),
    // so each is checked against the other charges and orders on its own card.
    const o = byId.get(s.candidates[0].orderId)!;
    const key = `${t.amountCents}|${o.cardId}|${o.platform.trim().toLowerCase()}|${o.day ?? o.orderDate}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const out: { txnId: number; orderId: number; single?: true }[] = [];
  for (const group of groups.values()) {
    const picked = group.map(s => byId.get(s.candidates[0].orderId)!);
    const ids = new Set(group.map(s => s.txnId)), oids = new Set(picked.map(o => o.id));
    const o0 = picked[0], charge = -txns.find(x => x.id === group[0].txnId)!.amountCents;
    if (oids.size !== group.length) continue;
    if (picked.some(o => o.cancelled || (o.linkedCents ?? 0) !== 0 || takenOrderIds.has(o.id))) continue;
    const posts = group.map(s => txns.find(x => x.id === s.txnId)!.postedDate);
    // Blocking checks look as far as a late charge can post, so a late fit is never missed.
    const near = (o: MatchOrder, postedDate: string) => { const d = dayDiff(o.day ?? o.orderDate, postedDate); return d >= CHARGE_MIN_DAYS && d <= LATE_CHARGE_MAX_DAYS; };
    const shopSame = (o: MatchOrder) => o.platform.trim().toLowerCase() === o0.platform.trim().toLowerCase();
    const sameCardAs = (a: MatchAccount | undefined) => !!a && o0.cardId != null && sameCard(a, o0.cardId, cardLastFours);
    // another open charge this order's shop could have made
    const otherCharge = txns.some(t => {
      if (ids.has(t.id) || !open(t) || t.amountCents >= 0) return false;
      if (!sameCardAs(acct.get(t.accountId)) || !retailerHit(o0.platform, t.description)) return false;
      return picked.some(o => near(o, t.postedDate)) && (() => { const e = remainingChargeCents(o0); return -t.amountCents >= e.min && -t.amountCents <= e.max; })();
    });
    // another order (cancelled ones too) that this charge could belong to
    const otherOrder = orders.some(o => {
      if (oids.has(o.id) || o.cardId !== o0.cardId || !shopSame(o) || (!o.cancelled && (takenOrderIds.has(o.id) || orderCovered(o)))) return false;
      if (!posts.some(d => near(o, d))) return false;
      const e = remainingChargeCents(o);
      return charge >= e.min && charge <= e.max;
    });
    if (otherCharge || otherOrder) continue;
    for (const s of group) out.push({ txnId: s.txnId, orderId: s.candidates[0].orderId, ...(group.length === 1 ? { single: true as const } : {}) });
  }
  return out;
}

/**
 * N identical-amount charges and N orders of one shop on one card, each with its full (exact) amount open, with nothing else in
 * play: paired oldest charge to oldest order, however far apart they post (a twin pair needs the same day and window).
 * Returns txnId -> orderId; the caller links only when autoMatch is on.
 */
export function closedSpreadPairs(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours, takenOrderIds: Set<number> = new Set(),
): { txnId: number; orderId: number }[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const usable = (o: MatchOrder) => !o.cancelled && o.cardId != null && !takenOrderIds.has(o.id) && !orderCovered(o);
  const groups = new Map<string, MatchOrder[]>();
  for (const o of orders) {
    const e = remainingChargeCents(o);
    if (!usable(o) || !e.exact || (o.linkedCents ?? 0) !== 0 || o.paypal || o.shipDay) continue;
    const key = `${o.cardId}|${o.platform.trim().toLowerCase()}|${e.min}`;
    groups.set(key, [...(groups.get(key) ?? []), o]);
  }
  const out: { txnId: number; orderId: number }[] = [];
  for (const grp of groups.values()) {
    if (grp.length < 2) continue;
    const o0 = grp[0], amount = remainingChargeCents(o0).min;
    const fits = (o: MatchOrder, t: MatchTxn) => { const d = dayDiff(o.day ?? o.orderDate, t.postedDate); return d >= CHARGE_MIN_DAYS && d <= LATE_CHARGE_MAX_DAYS; };
    const charges = txns.filter(t => {
      const a = acct.get(t.accountId);
      return open(t) && -t.amountCents === amount && !!a && sameCard(a, o0.cardId!, cardLastFours) && retailerHit(o0.platform, t.description) && !descriptionIsPayPal(t.description)
        && grp.some(o => fits(o, t));
    }).sort((x, y) => x.postedDate.localeCompare(y.postedDate) || x.id - y.id);
    if (charges.length !== grp.length || charges.some(t => grp.some(o => namesOtherOrder(o.orderNumber, o.platform, t.description)))) continue;
    const ids = new Set(grp.map(o => o.id));
    // another order (cancelled ones too) this amount could belong to
    if (orders.some(o => !ids.has(o.id) && o.cardId === o0.cardId && o.platform.trim().toLowerCase() === o0.platform.trim().toLowerCase()
      && (o.cancelled || usable(o)) && remainingChargeCents(o).min <= amount && amount <= remainingChargeCents(o).max && charges.some(t => fits(o, t)))) continue;
    const sorted = [...grp].sort((x, y) => (x.day ?? x.orderDate).localeCompare(y.day ?? y.orderDate) || x.id - y.id);
    if (!sorted.every((o, i) => fits(o, charges[i]))) continue;
    sorted.forEach((o, i) => out.push({ txnId: charges[i].id, orderId: o.id }));
  }
  return out;
}

// ---- Rule 2b: split shipments (several charges, one order) ----

export type SplitSuggestion = { orderId: number; subsets: number[][] }; // each subset: txn ids, sorted

/** All subsets (size >= minSize) of `items` whose sum falls in [min, max]. n is small (<= 12), so a bitmask walk is fine. */
function subsetsInRange<T>(items: T[], value: (x: T) => number, min: number, max: number, minSize: number): T[][] {
  const out: T[][] = [];
  const n = items.length;
  for (let mask = 1; mask < (1 << n); mask++) {
    let sum = 0, size = 0;
    for (let i = 0; i < n; i++) if (mask & (1 << i)) { sum += value(items[i]); size++; }
    if (size < minSize || sum < min || sum > max) continue;
    out.push(items.filter((_, i) => (mask & (1 << i)) !== 0));
  }
  return out;
}

/**
 * Amazon, Walmart and Best Buy charge per shipment: several charges from the order's retailer (the description names
 * it) on the order's card, 0-7 days after the order date, that add up to what is still to be charged for the order
 * (exact, or inside the tax window). More than 8 candidate charges: no search, the row stays in the inbox. Two or three
 * different subsets that both fit are all reported, so the caller keeps the rows 'suggested' and the user picks; more
 * than SPLIT_MAX_OPTIONS is a guess and nothing is suggested. `claimedTxnIds` (rows an earlier rule took) are not offered.
 */
export function suggestSplits(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours,
  takenOrderIds: Set<number> = new Set(), claimedTxnIds: Set<number> = new Set(),
): SplitSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const out: SplitSuggestion[] = [];
  const claimed = new Set(claimedTxnIds);
  const charges = txns.filter(t => open(t) && t.amountCents < 0 && !claimed.has(t.id));
  for (const o of [...orders].sort((x, y) => x.id - y.id)) {
    if (o.cancelled || o.cardId == null || takenOrderIds.has(o.id) || orderCovered(o)) continue;
    const cand = charges.filter(t => {
      if (claimed.has(t.id)) return false;
      const a = acct.get(t.accountId);
      if (!a || (a.creditCardId == null && !a.last4)) return false;
      if (!sameCard(a, o.cardId!, cardLastFours)) return false;
      // another shop's charge (a vending machine, a coffee) is never part of this order's shipments
      return inChargeWindow(o, t) && retailerHit(o.platform, t.description) && !namesOtherOrder(o.orderNumber, o.platform, t.description);
    });
    if (cand.length < 2 || cand.length > SPLIT_MAX_CHARGES) continue;
    const e = remainingChargeCents(o);
    // A subset must be on one card account (the candidates already are on this order's card; accounts may differ by last4).
    const subs = subsetsInRange(cand, t => -t.amountCents, e.min, e.max, 2)
      .filter(sub => new Set(sub.map(t => t.accountId)).size === 1);
    if (subs.length === 0 || subs.length > SPLIT_MAX_OPTIONS) continue;
    const subsets = subs.map(sub => sub.map(t => t.id).sort((a, b) => a - b));
    out.push({ orderId: o.id, subsets });
    for (const sub of subsets) for (const id of sub) claimed.add(id);
  }
  return out;
}

// ---- Rule 3: refunds to returns, and charge-and-refund pairs ----

export type RefundSuggestion = { txnId: number; candidates: { returnId: number; orderId: number; partial: boolean }[] };

/**
 * A credit (positive amount) on a card account matches a refunded return on that card, 0-10 days after the refund date,
 * when it is no more than what is left of the refund (refunds can arrive in parts). Returns where the credit is exactly
 * what is left win; only when there are none are partial candidates offered. Returns in `takenReturnIds` are refunded
 * in full by linked credits already.
 */
export function suggestRefunds(
  txns: MatchTxn[], accounts: MatchAccount[], returns: MatchReturn[], cardLastFours: CardLastFours, takenReturnIds: Set<number> = new Set(),
): RefundSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const out: RefundSuggestion[] = [];
  for (const t of txns) {
    if (!open(t) || t.amountCents <= 0) continue;
    const a = acct.get(t.accountId);
    if (!a || (a.creditCardId == null && !a.last4)) continue;
    const rest = (r: MatchReturn) => r.refundCents - (r.linkedCents ?? 0);
    const all = returns.filter(r => {
      if (takenReturnIds.has(r.id) || r.cardId == null || r.refundedDate == null || rest(r) <= 0 || t.amountCents > rest(r)) return false;
      if (!sameCard(a, r.cardId, cardLastFours)) return false;
      const d = dayDiff(r.refundedDate, t.postedDate);
      return d >= 0 && d <= REFUND_MAX_DAYS;
    });
    if (all.length === 0) continue;
    const exact = all.filter(r => rest(r) === t.amountCents);
    const cand = (exact.length > 0 ? exact : all).sort((x, y) => x.id - y.id);
    out.push({ txnId: t.id, candidates: cand.map(r => ({ returnId: r.id, orderId: r.orderId, partial: rest(r) !== t.amountCents })) });
  }
  return out;
}

/** The known retailer a description names: its key and the text that matched (what a rule pattern must contain). */
export function retailerHit2(description: string): { key: string; text: string } | null {
  for (const [k, re] of Object.entries(RETAILER_WORDS)) { const m = re.exec(description); if (m) return { key: k, text: m[0].toLowerCase() }; }
  return null;
}

/** A short key for who a row is from: a known retailer's name, else the first letter-word of the description. */
export function merchantKey(description: string): string {
  const known = retailerHit2(description);
  if (known) return known.key;
  const words = description.toLowerCase().replace(/[^a-z\s]+/g, ' ').split(/\s+/).filter(w => w.length >= 2);
  return words.slice(0, 1).join(' ');
}

export type PairSuggestion = { chargeId: number; refundId: number; days: number };

/**
 * Two rows on the same card with opposite, equal amounts, the credit 0-30 days after the charge, from the same
 * retailer: a cancelled order, or an authorization that was charged again. Rows on different cards never pair.
 * Each row is in at most one pair; the closest dates win, then the lower ids.
 */
export function suggestPairs(txns: MatchTxn[], accounts: MatchAccount[]): PairSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const isCard = (a: MatchAccount | undefined) => !!a && (a.creditCardId != null || !!a.last4);
  const same = (x: MatchAccount, y: MatchAccount) => x.id === y.id || (x.creditCardId != null && x.creditCardId === y.creditCardId);
  const cand = txns.filter(t => open(t) && t.amountCents !== 0 && isCard(acct.get(t.accountId)));
  const charges = cand.filter(t => t.amountCents < 0);
  const credits = cand.filter(t => t.amountCents > 0);
  const all: PairSuggestion[] = [];
  for (const c of charges) for (const r of credits) {
    if (r.amountCents !== -c.amountCents || !same(acct.get(c.accountId)!, acct.get(r.accountId)!)) continue;
    const days = dayDiff(c.postedDate, r.postedDate);
    if (days < 0 || days > PAIR_DAYS) continue;
    const k = merchantKey(c.description);
    if (!k || k !== merchantKey(r.description)) continue;
    all.push({ chargeId: c.id, refundId: r.id, days });
  }
  all.sort((x, y) => x.days - y.days || x.chargeId - y.chargeId || x.refundId - y.refundId);
  const used = new Set<number>();
  const out: PairSuggestion[] = [];
  for (const p of all) {
    if (used.has(p.chargeId) || used.has(p.refundId)) continue;
    used.add(p.chargeId); used.add(p.refundId);
    out.push(p);
  }
  return out;
}

// ---- Rule 3c: the refund of a cancelled order's linked charge ----

/** Days after a linked charge that its cancellation refund can still arrive. */
export const CANCEL_REFUND_DAYS = 60;
export type CancelledCharge = { accountId: number; creditCardId: number | null; postedDate: string; cents: number; merchant: string };
/** A cancelled order with money charged to it: its linked charge rows, and what refund links it already holds (cents). */
export type MatchCancelled = { orderId: number; darkbloom: boolean; charges: CancelledCharge[]; refundedCents: number };
export type CancelRefundSuggestion = { txnId: number; orders: { orderId: number; darkbloom: boolean }[] };

/**
 * An open credit that returns the money of a cancelled order whose charge was linked before the cancel. It must be on the
 * same card account as that charge row (same account, or same creditCardId), from the same merchant, 0-60 days after the
 * charge, for the amount of one linked charge or of all of the order's linked charges together (what is left, once a refund
 * is linked). Several orders can fit; the user then picks.
 */
export function suggestCancelRefunds(txns: MatchTxn[], accounts: MatchAccount[], cancelled: MatchCancelled[]): CancelRefundSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const same = (x: MatchAccount | undefined, c: CancelledCharge) => !!x && (x.id === c.accountId || (x.creditCardId != null && x.creditCardId === c.creditCardId));
  const out: CancelRefundSuggestion[] = [];
  for (const t of txns) {
    if (!open(t) || t.amountCents <= 0) continue;
    const a = acct.get(t.accountId);
    const key = merchantKey(t.description);
    if (!a || !key) continue;
    const orders: CancelRefundSuggestion['orders'] = [];
    for (const o of cancelled) {
      const total = o.charges.reduce((x, c) => x + c.cents, 0);
      if (o.charges.length === 0 || o.refundedCents >= total) continue;
      // A refund already linked: only what is left, taken as the whole order again.
      const sets = o.refundedCents > 0 ? [o.charges] : [...o.charges.map(c => [c]), ...(o.charges.length > 1 ? [o.charges] : [])];
      const fits = sets.some(set => {
        const sum = set.reduce((x, c) => x + c.cents, 0);
        if (sum !== t.amountCents + (set === o.charges ? o.refundedCents : 0)) return false;
        return set.every(c => same(a, c) && c.merchant === key && dayDiff(c.postedDate, t.postedDate) >= 0 && dayDiff(c.postedDate, t.postedDate) <= CANCEL_REFUND_DAYS);
      });
      if (fits) orders.push({ orderId: o.orderId, darkbloom: o.darkbloom });
    }
    if (orders.length) out.push({ txnId: t.id, orders: orders.sort((x, y) => x.orderId - y.orderId) });
  }
  return out;
}

/** The credits a cancel-refund suggestion can link at once: one order, and no other credit is offered that order. */
export function cancelRefundAutoPicks(sug: Map<number, Suggestion>): Map<number, { orderId: number; darkbloom: boolean }> {
  const offers = new Map<number, number>();
  for (const sg of sug.values()) if (sg.kind === 'cancel_refund') for (const o of sg.orders) offers.set(o.orderId, (offers.get(o.orderId) ?? 0) + 1);
  const out = new Map<number, { orderId: number; darkbloom: boolean }>();
  for (const [id, sg] of sug) if (sg.kind === 'cancel_refund' && sg.orders.length === 1 && offers.get(sg.orders[0].orderId) === 1) out.set(id, sg.orders[0]);
  return out;
}

/** The credits a refund suggestion can link at once: one return, refunded to the cent, and no other credit is offered that return. */
export function refundAutoPicks(sug: Map<number, Suggestion>): Map<number, number> {
  const offers = new Map<number, number>();
  for (const sg of sug.values()) if (sg.kind === 'refund') for (const r of sg.returns) offers.set(r.returnId, (offers.get(r.returnId) ?? 0) + 1);
  const out = new Map<number, number>();
  for (const [id, sg] of sug) if (sg.kind === 'refund' && sg.returns.length === 1 && !sg.returns[0].partial && offers.get(sg.returns[0].returnId) === 1) out.set(id, sg.returns[0].returnId);
  return out;
}

// ---- Rule 5: cashback credits ----

/** Open cashback receivables of one order (cents): what its books carry less what bank links already cleared. */
export type MatchRecv = {
  orderId: number; cardId: number | null; orderDate: string; cbCents: number; axCents: number; pcCents: number;
  /** The order's linked charges, each with the card cashback it earned. */
  charges?: { accountId: number; day: string; cents: number }[];
};
export type CashbackUnit = { orderId: number; cb: number; ax: number; portal: number; cents: number };
/**
 * One way to read a credit. `aggregate`: several orders, oldest first (only ever suggested). `partial`: a rewards
 * redemption taken from the card's open cashback oldest first, the last order only in part: it does not match
 * what the orders earned. `byCharge`: a partial over one order's own charges just before the credit, not a guess by order date.
 */
export type CashbackOption = { units: CashbackUnit[]; aggregate: boolean; partial?: boolean; byCharge?: boolean };
export type CashbackSuggestion = { txnId: number; portal: boolean; options: CashbackOption[] };
/** Portal payments are late: look back this far from the credit. */
export const PORTAL_LOOKBACK_DAYS = 120;

const unit = (orderId: number, cb: number, ax: number, portal: number): CashbackUnit => ({ orderId, cb, ax, portal, cents: cb + ax + portal });

/** Oldest-first prefix of `units` that sums to `amount` exactly (two orders or more), else null. */
function oldestFirstSum(units: (CashbackUnit & { date: string })[], amount: number): CashbackUnit[] | null {
  const sorted = [...units].sort((a, b) => a.date.localeCompare(b.date) || a.orderId - b.orderId);
  let sum = 0;
  const take: CashbackUnit[] = [];
  for (const u of sorted) {
    sum += u.cents;
    take.push({ orderId: u.orderId, cb: u.cb, ax: u.ax, portal: u.portal, cents: u.cents });
    if (sum === amount) return take.length >= 2 ? take : null;
    if (sum > amount) return null;
  }
  return null;
}

/** A card credit that pays out rewards ("MANUAL REWARDS REDEMPTION", "CASH BACK REDEMPTION", "STATEMENT CREDIT"). */
export const REWARDS_REDEMPTION = /\breward|\bcash\s*back\b|\bredemption\b|\bredeem|\bstatement\s+credit\b/i;

/**
 * Card cashback taken oldest first until `amount` is used up; the last order gives only what is left. Card rewards
 * that pool as points (Amazon Store Card) are redeemed in any amount, so no order or prefix of orders fits exactly.
 * null when the open cashback is less than the credit (the rest is rewards on spending outside the books).
 */
export function oldestFirstPartial(units: { orderId: number; cb: number; date: string }[], amount: number): CashbackUnit[] | null {
  if (amount <= 0) return null;
  const sorted = units.filter(u => u.cb > 0).sort((a, b) => a.date.localeCompare(b.date) || a.orderId - b.orderId);
  const take: CashbackUnit[] = [];
  let left = amount;
  for (const u of sorted) {
    const cb = Math.min(u.cb, left);
    take.push(unit(u.orderId, cb, 0, 0));
    left -= cb;
    if (left === 0) return take;
  }
  return null;
}

/** Card cashback is redeemed in the month it was earned, or in the first days of the next month (up to this day). */
export const CASHBACK_GRACE_DAY = 7;

/** "2027-01" for "2027-02". */
function prevMonth(ym: string): string {
  const y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

/**
 * Whether card cashback on an order dated `orderDate` can be in a credit posted on `postedDate` (both YYYY-MM-DD):
 * the same month, or the month before when the credit posts on day 1 to 7. Never a credit before the order.
 */
export function inCashbackWindow(orderDate: string, postedDate: string): boolean {
  const o = orderDate.slice(0, 10), p = postedDate.slice(0, 10);
  if (o > p) return false;
  if (o.slice(0, 7) === p.slice(0, 7)) return true;
  return Number(p.slice(8, 10)) <= CASHBACK_GRACE_DAY && o.slice(0, 7) === prevMonth(p.slice(0, 7));
}

/** At most this many sets of orders are offered for one credit; more fits than this are not worth picking from. */
export const MAX_CASHBACK_SETS = 5;
/** The exact search keeps one byte per (order, cent): above this the credit falls back to the oldest-first sum. */
const SUBSET_CELLS = 8_000_000;

/**
 * Sets of two orders or more whose cents add up to `amount` exactly, at most `max`, oldest orders first (the
 * oldest-first prefix, when it fits, is the first set). Any orders may be skipped. A table of which sums the later
 * orders can still make keeps the walk to sets that finish, so `max` sets cost about `max` x orders steps.
 */
export function exactSubsets(units: (CashbackUnit & { date: string })[], amount: number, max = MAX_CASHBACK_SETS): CashbackUnit[][] {
  const items = units.filter(u => u.cents > 0).sort((a, b) => a.date.localeCompare(b.date) || a.orderId - b.orderId);
  const n = items.length, w = amount + 1;
  if (n < 2 || amount <= 0 || !Number.isInteger(amount) || (n + 1) * w > SUBSET_CELLS) {
    const prefix = n >= 2 && amount > 0 ? oldestFirstSum(items, amount) : null;
    return prefix ? [prefix] : [];
  }
  // can[i * w + s]: orders i.. can make s exactly (the empty set makes 0).
  const can = new Uint8Array((n + 1) * w);
  can[n * w] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const c = items[i].cents, row = i * w, next = row + w;
    for (let s = 0; s <= amount; s++) can[row + s] = can[next + s] | (s >= c ? can[next + s - c] : 0);
  }
  const out: CashbackUnit[][] = [];
  const pick: number[] = [];
  const walk = (i: number, left: number): void => {
    if (out.length >= max) return;
    if (left === 0) {
      if (pick.length >= 2) out.push(pick.map(k => ({ orderId: items[k].orderId, cb: items[k].cb, ax: items[k].ax, portal: items[k].portal, cents: items[k].cents })));
      return;
    }
    if (i >= n || !can[i * w + left]) return;
    const c = items[i].cents;
    if (c <= left && can[(i + 1) * w + left - c]) { pick.push(i); walk(i + 1, left - c); pick.pop(); }
    walk(i + 1, left);
  };
  walk(0, amount);
  return out;
}

/** A shipment's reward is redeemed at most this many days after its charge posts (2 to 9 seen). */
export const REWARD_LAG_DAYS = 10;
/** A reward that matches no charges exactly waits this long for late charges and rewards; then it links to the oldest charges and the gap is flagged. */
export const REWARD_SETTLE_DAYS = 5;

/**
 * Read a rewards redemption by the card's charges: each shipment is charged on its own and its reward follows days later,
 * whatever month the order is from. `exact`: the sets of charges that add up to the credit. `fifo`: when none does, the
 * oldest charges first, the last in part; only one that stays on a single order may link by itself, since a split over several can
 * hide a wrong rate. An order never gets more than its open cashback, give or take the cent each shipment is rounded by.
 */
function rewardByCharge(t: MatchTxn, mine: MatchRecv[]): { exact: CashbackOption[]; fifo: CashbackOption | null } {
  const room = new Map(mine.map(r => [r.orderId, r.cbCents]));
  const shipped = mine.flatMap(r => (r.charges ?? [])
    .filter(c => c.accountId === t.accountId && c.cents <= r.cbCents + 1 && dayDiff(c.day, t.postedDate) >= 1 && dayDiff(c.day, t.postedDate) <= REWARD_LAG_DAYS)
    .map(c => ({ ...unit(r.orderId, c.cents, 0, 0), date: c.day })));
  const option = (us: CashbackUnit[], partial?: true): CashbackOption | null => {
    const sum = new Map<number, number>();
    for (const u of us) sum.set(u.orderId, (sum.get(u.orderId) ?? 0) + u.cb);
    if ([...sum].some(([id, cents]) => cents > room.get(id)! + us.filter(u => u.orderId === id).length)) return null;
    return { units: [...sum].map(([id, cents]) => unit(id, cents, 0, 0)), aggregate: sum.size > 1, ...(partial ? { partial, byCharge: sum.size === 1 } : {}) };
  };
  const sets = [...shipped.filter(u => u.cents === t.amountCents).map(u => [u]), ...exactSubsets(shipped, t.amountCents)];
  // At the cap another reading may be hidden, so none of them is certain.
  const exact = new Map(sets.length >= MAX_CASHBACK_SETS ? [] : sets.flatMap(us => { const o = option(us); return o ? [[o.units.map(u => `${u.orderId}:${u.cb}`).sort().join(), o] as const] : []; }));
  const fifo = oldestFirstPartial(shipped, t.amountCents);
  return { exact: [...exact.values()], fifo: fifo && option(fifo, true) };
}

/**
 * A credit on a card matches open `cashback_card_recv` / `amex_offer_recv` on that card. Card cashback only counts
 * from orders in the cashback window (`inCashbackWindow`); an Amex offer on its own posts on Amex's schedule, so it
 * matches any earlier order. One order exact first (its card cashback, its Amex offer, or both; several that fit are
 * all reported and the user picks), else every exact set of window orders (`exactSubsets`, only ever suggested). A
 * rewards redemption is first read by the card's charges (`rewardByCharge`); one that fits nothing exactly is offered oldest
 * charge first, or oldest order first when the charges do not cover it. A rewards redemption with exactly one exact option
 * is linked at once, and one oldest charge first after REWARD_SETTLE_DAYS (rewardsAutoPick in bank/autofix.ts), autoMatch or not.
 */
export function suggestCashbackCredits(txns: MatchTxn[], accounts: MatchAccount[], recvs: MatchRecv[], cardLastFours: CardLastFours): CashbackSuggestion[] {
  const acct = new Map(accounts.map(a => [a.id, a]));
  const out: CashbackSuggestion[] = [];
  for (const t of txns) {
    if (!open(t) || t.amountCents <= 0) continue;
    const a = acct.get(t.accountId);
    if (!a || (a.creditCardId == null && !a.last4)) continue;
    const mine = recvs.filter(r => r.cardId != null && sameCard(a, r.cardId, cardLastFours) && r.orderDate <= t.postedDate && r.cbCents + r.axCents > 0)
      .sort((x, y) => x.orderId - y.orderId);
    const byCharge = REWARDS_REDEMPTION.test(t.description ?? '') ? rewardByCharge(t, mine) : null;
    if (byCharge?.exact.length) { out.push({ txnId: t.id, portal: false, options: byCharge.exact }); continue; }
    const inWindow = mine.filter(r => inCashbackWindow(r.orderDate, t.postedDate));
    const win = new Set(inWindow.map(r => r.orderId));
    const singles: CashbackOption[] = [];
    for (const r of mine) {
      const w = win.has(r.orderId);
      const fit = w && r.cbCents === t.amountCents ? unit(r.orderId, r.cbCents, 0, 0)
        : r.axCents === t.amountCents ? unit(r.orderId, 0, r.axCents, 0)
        : w && r.cbCents + r.axCents === t.amountCents ? unit(r.orderId, r.cbCents, r.axCents, 0) : null;
      if (fit) singles.push({ units: [fit], aggregate: false });
    }
    if (singles.length > 0) { out.push({ txnId: t.id, portal: false, options: singles }); continue; }
    const sets = exactSubsets(inWindow.map(r => ({ ...unit(r.orderId, r.cbCents, r.axCents, 0), date: r.orderDate })), t.amountCents);
    if (sets.length) { out.push({ txnId: t.id, portal: false, options: sets.map(units => ({ units, aggregate: true })) }); continue; }
    // A rewards redemption in any amount: oldest charge first, else the window's open cashback oldest first, the last in part.
    if (!byCharge) continue;
    if (byCharge.fifo) { out.push({ txnId: t.id, portal: false, options: [byCharge.fifo] }); continue; }
    const fifo = oldestFirstPartial(inWindow.map(r => ({ orderId: r.orderId, cb: r.cbCents, date: r.orderDate })), t.amountCents);
    if (fifo) out.push({ txnId: t.id, portal: false, options: [{ units: fifo, aggregate: true, partial: true }] });
  }
  return out;
}

/**
 * Portal payments (Rakuten, TopCashback ...) come only from a rule that names the row a portal credit; they match open
 * `cashback_portal_recv` on orders dated up to 120 days before the credit. One order exact, else the oldest-first sum.
 */
export function suggestPortalCashback(txns: MatchTxn[], recvs: MatchRecv[]): CashbackSuggestion[] {
  const out: CashbackSuggestion[] = [];
  for (const t of txns) {
    if (t.amountCents <= 0) continue;
    const mine = recvs.filter(r => r.pcCents > 0 && dayDiff(r.orderDate, t.postedDate) >= 0 && dayDiff(r.orderDate, t.postedDate) <= PORTAL_LOOKBACK_DAYS)
      .sort((x, y) => x.orderId - y.orderId);
    const singles: CashbackOption[] = mine.filter(r => r.pcCents === t.amountCents).map(r => ({ units: [unit(r.orderId, 0, 0, r.pcCents)], aggregate: false }));
    if (singles.length > 0) { out.push({ txnId: t.id, portal: true, options: singles }); continue; }
    const agg = oldestFirstSum(mine.map(r => ({ ...unit(r.orderId, 0, 0, r.pcCents), date: r.orderDate })), t.amountCents);
    if (agg) out.push({ txnId: t.id, portal: true, options: [{ units: agg, aggregate: true }] });
  }
  return out;
}

// ---- Rule 8: user-made rules ----

export type MatchRuleIn = {
  id: number; bankAccountId: number | null; pattern: string; isRegex: boolean; sign: string; minCents: number | null; maxCents: number | null;
  action: string; enabled: boolean; costCategory?: string | null;
};
/** What a rule did to one row. `partnerId`: the other side of a transfer_to. */
export type RuleHit = { txnId: number; ruleId: number; action: string; partnerId?: number };

/** A regex that does not compile (or is absurdly long) never matches and never throws. */
export function ruleMatches(rule: MatchRuleIn, t: Pick<MatchTxn, 'accountId' | 'amountCents' | 'description'>): boolean {
  if (!rule.enabled || !rule.pattern) return false;
  if (rule.bankAccountId != null && rule.bankAccountId !== t.accountId) return false;
  if (rule.sign === 'debit' && t.amountCents >= 0) return false;
  if (rule.sign === 'credit' && t.amountCents <= 0) return false;
  const abs = Math.abs(t.amountCents);
  if (rule.minCents != null && abs < rule.minCents) return false;
  if (rule.maxCents != null && abs > rule.maxCents) return false;
  if (rule.isRegex) {
    if (rule.pattern.length > 200) return false;
    try { return new RegExp(rule.pattern, 'i').test(t.description); } catch { return false; }
  }
  const d = t.description.toLowerCase(), p = rule.pattern.toLowerCase();
  if (d.includes(p)) return true;
  // "Eigen Labs" also matches "EigenLabs": spaces differ between banks' descriptors
  const ds = d.replace(/\s+/g, ''), ps = p.replace(/\s+/g, '');
  return ps.length > 0 && ds.includes(ps);
}

/**
 * Run the rules over open rows nobody else claimed. The first enabled rule (lowest id) that matches a row wins, whether
 * or not it can act: an `ignore` rule does nothing on a mapped account, a `cost` rule needs a category and a debit on
 * a mapped account, `darkbloom` and `cashback_portal` need a credit, the other moves (bank/moves.ts) their sign and a mapped account, `transfer_to:<id>` needs an open opposite row of
 * the same amount on that account within TRANSFER_DAYS (else the row stays open). Rows are taken in id order.
 */
export function matchRules(txns: MatchTxn[], rules: MatchRuleIn[], mappedAccountIds: Set<number>): RuleHit[] {
  const sortedRules = [...rules].sort((a, b) => a.id - b.id);
  const rows = txns.filter(open).sort((a, b) => a.id - b.id);
  const used = new Set<number>();
  const hits: RuleHit[] = [];
  for (const t of rows) {
    if (used.has(t.id) || t.amountCents === 0) continue;
    const rule = sortedRules.find(r => ruleMatches(r, t));
    if (!rule) continue;
    const hit = { txnId: t.id, ruleId: rule.id, action: rule.action };
    const a = rule.action;
    if (a === 'personal') hits.push(hit);
    else if (a === 'ignore') { if (!mappedAccountIds.has(t.accountId)) hits.push(hit); }
    else if (a === 'cost') { if (rule.costCategory && t.amountCents < 0 && mappedAccountIds.has(t.accountId)) hits.push(hit); }
    else if (a === 'darkbloom' || a === 'cashback_portal') { if (t.amountCents > 0) hits.push(hit); }
    else if (isMove(a)) { if (!moveRefusal(a, t.amountCents, mappedAccountIds.has(t.accountId))) hits.push(hit); }
    else if (a.startsWith('transfer_to:')) {
      const target = Number(a.slice('transfer_to:'.length));
      if (!Number.isInteger(target) || target === t.accountId) continue;
      const partner = rows
        .filter(p => p.id !== t.id && !used.has(p.id) && p.accountId === target && Math.sign(p.amountCents) === -Math.sign(t.amountCents) && Math.abs(p.amountCents) === Math.abs(t.amountCents)
          && Math.abs(dayDiff(t.postedDate, p.postedDate)) <= TRANSFER_DAYS)
        .sort((x, y) => Math.abs(dayDiff(t.postedDate, x.postedDate)) - Math.abs(dayDiff(t.postedDate, y.postedDate)) || x.id - y.id)[0];
      if (partner) { used.add(partner.id); hits.push({ ...hit, partnerId: partner.id }); }
    }
    // A row that already has its hit must not be picked later as another row's transfer partner.
    if (hits.length > 0 && hits[hits.length - 1].txnId === t.id) used.add(t.id);
  }
  return hits;
}

// ---- Rule 4: deposits to payouts ----

/** A paid order that is waiting for its deposit. `openCents` = paid amount minus what payout / fee / returns links already cleared. */
export type MatchPayout = {
  orderId: number; buyerId: number | null; paidDay: string; paidCents: number; openCents: number;
  /** What the group actually paid for this order and is still open, when that is less than `openCents` (BFMR's amount_paid vs its total_payout). Subset searches use it. */
  payOpenCents?: number;
  /** The group reports it has paid this order (BG bgPaidAmount > 0, or BFMR amount_paid): its amounts are real, not expected. */
  groupPaid?: boolean;
  /** BuyingGroup only: the day its receipt for this order was paid out (Order.bgPayoutDay). Its deposit posts 0-3 days later. */
  payoutDay?: string | null;
  /** The buyer's name: a deposit whose payee is no known alias but names one buyer is searched among that buyer's orders. */
  buyerName?: string | null;
  /** BuyingGroup only: how many tracking numbers the order has (it pays the tracking reward per tracking number). Missing counts as 1. */
  trackings?: number;
};
/** The cents of an order a search should count: what the group actually paid when known, else its open amount. */
const searchCents = (p: MatchPayout): number => p.payOpenCents != null && p.payOpenCents > 0 ? Math.min(p.payOpenCents, p.openCents) : p.openCents;
export type DepositPart = { orderId: number; cents: number }; // cents of the deposit that go to this order
export type DepositOption = {
  how: 'single' | 'batch' | 'subset' | 'near' | 'payment' | 'bonus';
  buyerId: number | null;
  parts: DepositPart[];
  /** Open payout cents of the chosen orders; above the deposit means a shortfall. */
  totalCents: number;
  shortfallCents: number;
  /** The group payment this deposit was matched to ("bfmr:2026-07-09", "bg:<id>", ...), when one was. */
  payment?: string;
  /**
   * `how: 'bonus'` only: cents the deposit holds above the orders' own amounts (BuyingGroup's pre-scan bonus). The parts carry the
   * orders' full amounts; parts plus this bonus is the deposit. It links as `payout_bonus` and posts to Other income.
   */
  bonusCents?: number;
  /** `how: 'bonus'` only: found from the orders' receipt payout days (Order.bgPayoutDay), not their credit days. */
  byPayoutDay?: boolean;
};
/** `fromGroup`: the options come from a payment the group's own API reported (its orders, or what it paid), so an exact one links without a review. */
export type DepositSuggestion = { txnId: number; buyerId: number | null; aliased: boolean; fromGroup?: boolean; options: DepositOption[] };

/** A payment a buying group made (stored from its sync): total, day, buyer and the orders it paid with their cents. */
export type MatchGroupPayment = { id: number; group?: string; ref?: string; buyerId: number | null; buyerName: string | null; paidDay: string; amountCents: number; orders: DepositPart[]; /** BuyingGroup: the bonus cents BG's own activity feed credited in this payment (raises the 5 cents a tracking cap). */ bonusCents?: number };
/** A deposit may land this many days after the group's payment day. */
export const GROUP_PAYMENT_DAYS = 7;
/** ... or this many days before it (payments stored by an older sync carry the received day, one after the send day the bank posts on). */
export const GROUP_PAYMENT_EARLY_DAYS = 1;

export const DEPOSIT_DAYS = 30;
export const DEPOSIT_MAX_ORDERS = 30;
export const DEPOSIT_NEAR_PCT = 3;
const DEPOSIT_MAX_OPTIONS = 4;

/**
 * Deposits through a channel that does not name the payer the same way each time, or that many payers share: Zelle,
 * PayPal, Venmo, Cash App, Apple Cash, checks (mobile, remote, branch, ATM, teller), cash, and transfers between accounts.
 * Their description never narrows a deposit to a buyer and is never learned. ACH and direct deposit names are.
 */
const GENERIC_PAYEE = /\b(?:ZELLE|PAYPAL|VENMO|CASH ?APP|SQUARE ?CASH|APPLE ?CASH|CHECK|CHK|CHEQUE|MOBILE ?DEP\w*|REMOTE ?DEP\w*|E-?DEPOSIT|ATM|BRANCH|TELLER|CASH DEP\w*|(?:ONLINE|INTERNAL|INSTANT|MOBILE) (?:BANKING )?TRANSFER|TRANSFER FROM|XFER FROM)\b/;
export function genericPayee(description: string): boolean {
  return GENERIC_PAYEE.test(description.toUpperCase().replace(/[^A-Z0-9 -]/g, ' ').replace(/\s+/g, ' '));
}

/** Description -> alias token: uppercase, dates and digits stripped, other punctuation to spaces, whitespace collapsed. */
export function payeeToken(description: string): string {
  const t = description.toUpperCase()
    .replace(/\b\d{1,4}[/.-]\d{1,2}(?:[/.-]\d{1,4})?\b/g, ' ')
    .replace(/[0-9]/g, ' ')
    .replace(/[^A-Z&' ]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return t.length >= 3 ? t : '';
}

/**
 * Split a deposit across the chosen orders. Each order gets at most its open amount. When the open total is more than the
 * deposit (a shortfall, or a piece of a bigger payout) the cash is shared pro rata; floor shares, the remainder goes to the
 * largest open orders without passing any order's open amount. null when the open total is less than the deposit.
 */
export function allocateDeposit(depositCents: number, picks: { orderId: number; openCents: number }[]): DepositPart[] | null {
  const total = picks.reduce((a, p) => a + p.openCents, 0);
  if (picks.length === 0 || depositCents <= 0 || total < depositCents) return null;
  if (total === depositCents) return picks.map(p => ({ orderId: p.orderId, cents: p.openCents }));
  const parts = picks.map(p => ({ orderId: p.orderId, cents: Math.floor(p.openCents * depositCents / total), open: p.openCents }));
  let rest = depositCents - parts.reduce((a, p) => a + p.cents, 0);
  for (const p of [...parts].sort((a, b) => b.open - a.open || a.orderId - b.orderId)) {
    if (rest <= 0) break;
    if (p.cents < p.open) { p.cents++; rest--; }
  }
  return parts.map(p => ({ orderId: p.orderId, cents: p.cents })).filter(p => p.cents > 0);
}

const optionOf = (how: DepositOption['how'], buyerId: number | null, orders: MatchPayout[], deposit: number, payment?: string): DepositOption => {
  const sorted = [...orders].sort((a, b) => a.orderId - b.orderId);
  const total = sorted.reduce((a, o) => a + o.openCents, 0);
  const parts = allocateDeposit(deposit, sorted.map(o => ({ orderId: o.orderId, openCents: searchCents(o) })))!;
  return { how, buyerId, parts, totalCents: total, shortfallCents: total - deposit, ...(payment ? { payment } : {}) };
};

/** BuyingGroup adds up to this many cents per item when tracking is submitted before the carrier's first scan. */
export const BONUS_MAX_CENTS_PER_ORDER = 5;
/** The most bonus a set of orders can carry: the reward is per tracking number, each order counting as at least one. */
/** `bgBonus`: what BuyingGroup itself reported paying in the deposit's payment; it can exceed the tracking count (a bonus scanned earlier rides along). */
export const bonusCap = (ps: { trackings?: number }[], bgBonus = 0): number => Math.max(bgBonus, ps.reduce((a, p) => a + BONUS_MAX_CENTS_PER_ORDER * Math.max(1, p.trackings ?? 1), 0));
/** The buyer BuyingGroup deposits come from, by name. */
export const isBuyingGroupName = (name: string | null | undefined): boolean => !!name && /buying\s*group/i.test(name);
/** subsetSums stops looking after this many hits. */
export const SUBSET_HIT_CAP = 5000;

/** Meet in the middle: index subsets (size >= minSize) of `vals` whose sum is in [lo, hi]. Up to `limit`, smallest sums first. Stops entirely after SUBSET_HIT_CAP hits. */
export function subsetSums(vals: number[], lo: number, hi: number, minSize: number, limit: number): { idx: number[]; sum: number; key: string }[] {
  const n = vals.length;
  const h = n >> 1;
  const enumerate = (from: number, to: number) => {
    const out: { mask: number; sum: number }[] = [];
    const m = to - from;
    for (let mask = 0; mask < (1 << m); mask++) {
      let sum = 0;
      for (let i = 0; i < m; i++) if (mask & (1 << i)) sum += vals[from + i];
      out.push({ mask, sum });
    }
    return out;
  };
  const left = enumerate(0, h);
  const right = enumerate(h, n).sort((a, b) => a.sum - b.sum);
  const bits = (x: number) => { let c = 0; for (; x; x &= x - 1) c++; return c; };
  const hits: { idx: number[]; sum: number; key: string }[] = [];
  search: for (const l of left) {
    // first right sum >= lo - l.sum
    let a = 0, b = right.length;
    while (a < b) { const mid = (a + b) >> 1; if (right[mid].sum + l.sum < lo) a = mid + 1; else b = mid; }
    for (let k = a; k < right.length && right[k].sum + l.sum <= hi; k++) {
      if (bits(l.mask) + bits(right[k].mask) < minSize) continue;
      const idx: number[] = [];
      for (let i = 0; i < h; i++) if (l.mask & (1 << i)) idx.push(i);
      for (let i = 0; i < n - h; i++) if (right[k].mask & (1 << i)) idx.push(h + i);
      hits.push({ idx, sum: l.sum + right[k].sum, key: idx.join() });
      if (hits.length > SUBSET_HIT_CAP) break search;
    }
  }
  return hits.sort((a, b) => a.sum - b.sum || a.key.localeCompare(b.key)).slice(0, limit);
}


/** True when the deposit is from the payment's buyer: its payee name is that buyer's alias, or its text holds the buyer's name. */
const normWords = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
/** The buyer's name (3+ characters) is a word of the description. */
const namesBuyer = (buyerName: string | null | undefined, description: string): boolean => {
  const name = buyerName ? normWords(buyerName) : '';
  return name.length >= 3 && ` ${normWords(description)} `.includes(` ${name} `);
};

function fromPaymentBuyer(g: MatchGroupPayment, alias: number | null, description: string): boolean {
  if (g.buyerId == null) return false;
  if (alias != null) return alias === g.buyerId;
  return namesBuyer(g.buyerName, description);
}

/**
 * The one buyer a deposit's description names (a new account's descriptor, "CARDCENTER- 6354 | CREDITS", that is no alias yet),
 * or null when it names none or several.
 */
function namedBuyer(description: string, names: Map<number, string>): number | null {
  const hits = [...names].filter(([, name]) => namesBuyer(name, description)).map(([id]) => id);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Rule 4 first step: a group payment whose total is exactly the deposit, paid 0-7 days before it, by this deposit's buyer, with
 * every order still open and its per-order cents adding up to the total. One option per such payment, exactly its orders (no
 * subset search). When the orders are owed more than the deposit (fees) the shortfall shows as with any deposit.
 */
function paymentOptions(t: MatchTxn, alias: number | null, groupPayments: MatchGroupPayment[], openBy: Map<number, MatchPayout>, allBy: Map<number, MatchPayout> = openBy): { opt: DepositOption; day: string; id: number }[] {
  const opts: { opt: DepositOption; day: string; id: number }[] = [];
  for (const g of groupPayments) {
    if (g.amountCents !== t.amountCents || g.orders.length === 0) continue;
    const gap = dayDiff(g.paidDay, t.postedDate);
    if (gap < -GROUP_PAYMENT_EARLY_DAYS || gap > GROUP_PAYMENT_DAYS || !fromPaymentBuyer(g, alias, t.description)) continue;
    if (g.orders.reduce((a, o) => a + o.cents, 0) !== g.amountCents) continue; // some of its orders are not known: not exact
    // A negative part is a fee clawed back from an order an earlier payment already paid: that order only has to be a paid order
    // (its open amount is spent), and the part passes through as it is. Every other order must be open.
    const pos = g.orders.filter(o => o.cents >= 0), neg = g.orders.filter(o => o.cents < 0);
    if (pos.length === 0 || neg.some(o => !allBy.has(o.orderId))) continue;
    const picks = pos.map(o => openBy.get(o.orderId));
    if (picks.some(p => !p || p.openCents <= 0)) continue;
    const orders = picks as MatchPayout[];
    const negCents = neg.reduce((a, o) => a + o.cents, 0);
    const capped = pos.map(o => ({ orderId: o.orderId, cents: Math.min(o.cents, openBy.get(o.orderId)!.openCents) }));
    const cappedSum = capped.reduce((a, p) => a + p.cents, 0);
    // BuyingGroup credits each receipt 5 cents over the order's amount (its tracking reward), so the payment's per-order cents sit a few
    // cents above the orders' open amounts. The orders keep their full amounts and the difference is the bonus (a payout_bonus link),
    // the same booking receiptOptions makes. Only when every order's own cents are at least its open amount and the extra is at most 5 each.
    const bonus = g.amountCents - negCents - cappedSum;
    if (neg.length === 0 && bonus >= 1 && bonus <= bonusCap(pos.map(o => openBy.get(o.orderId)!), g.bonusCents) && pos.every(o => o.cents >= openBy.get(o.orderId)!.openCents)) {
      const sorted = capped.sort((a, b) => a.orderId - b.orderId);
      opts.push({ opt: { how: 'payment', buyerId: g.buyerId, parts: sorted, totalCents: cappedSum, shortfallCents: 0, bonusCents: bonus, ...(g.ref ? { payment: g.ref } : {}) }, day: g.paidDay, id: g.id });
      continue;
    }
    const posParts = cappedSum === g.amountCents - negCents ? capped
      : allocateDeposit(g.amountCents - negCents, [...orders].sort((a, b) => a.orderId - b.orderId).map(o => ({ orderId: o.orderId, openCents: o.openCents })));
    if (!posParts) continue;
    const parts = [...posParts, ...neg.map(o => ({ orderId: o.orderId, cents: o.cents }))].sort((a, b) => a.orderId - b.orderId);
    // what the orders are owed: open amounts of the positive orders less the fee clawed back; above the deposit means a shortfall
    const total = orders.reduce((a, o) => a + o.openCents, 0) + negCents;
    opts.push({ opt: { how: 'payment', buyerId: g.buyerId, parts, totalCents: total, shortfallCents: total - t.amountCents, ...(g.ref ? { payment: g.ref } : {}) }, day: g.paidDay, id: g.id });
  }
  return opts.sort((a, b) => a.day.localeCompare(b.day) || a.id - b.id);
}

/** Closeness of a deposit to a payment day: gap = deposit day minus paid day. A deposit after the payment beats one before it, at the same distance. */
const gapScore = (gap: number) => 2 * Math.abs(gap) + (gap < 0 ? 1 : 0);

/**
 * One-to-one closest-date assignment. `cands`: deposit id -> its candidates (a payment or an order, by key) with the gap in days.
 * Pairs are taken by lowest score; a deposit and a candidate are each used once. A deposit whose best unused score is shared by
 * several candidates keeps all of them (it cannot tell them apart), and they are spent. `contested`: its one candidate is also the
 * best of another deposit at the same score, so neither can claim it. A deposit missing from the result has nothing left to say.
 */
export function assignClosest(cands: Map<number, { key: number; gap: number }[]>): Map<number, { keys: number[]; contested: boolean }> {
  const out = new Map<number, { keys: number[]; contested: boolean }>();
  const used = new Set<number>();
  const pairs: { dep: number; key: number; score: number }[] = [];
  for (const [dep, list] of cands) for (const c of list) pairs.push({ dep, key: c.key, score: gapScore(c.gap) });
  for (const score of [...new Set(pairs.map(p => p.score))].sort((a, b) => a - b)) {
    const at = pairs.filter(p => p.score === score && !out.has(p.dep) && !used.has(p.key));
    const byDep = new Map<number, Set<number>>(), byKey = new Map<number, Set<number>>();
    for (const p of at) {
      (byDep.get(p.dep) ?? byDep.set(p.dep, new Set()).get(p.dep)!).add(p.key);
      (byKey.get(p.key) ?? byKey.set(p.key, new Set()).get(p.key)!).add(p.dep);
    }
    for (const [dep, keys] of byDep) out.set(dep, { keys: [...keys].sort((a, b) => a - b), contested: keys.size === 1 && byKey.get([...keys][0])!.size > 1 });
    for (const k of byKey.keys()) used.add(k);
  }
  return out;
}

/**
 * The deposit is a stored group payment with no order list: look only at that buyer's orders the group has paid (groupPaid), by
 * the cents it actually paid, for one order or a subset of the last 30 days that adds up to the deposit exactly. One option or
 * several; no near misses. Empty when none fits (the ordinary search then runs).
 */
function searchLabeled(t: MatchTxn, g: MatchGroupPayment, open: MatchPayout[], bonusBuyer = false): DepositOption[] {
  const A = t.amountCents, label = g.ref ?? undefined;
  const pool = open.filter(p => p.buyerId === g.buyerId && p.groupPaid && p.paidDay <= t.postedDate);
  const single = pool.filter(p => searchCents(p) === A).sort((a, b) => a.orderId - b.orderId);
  if (single.length > 0) return single.map(p => optionOf('single', g.buyerId, [p], A, label));
  const recent = pool.filter(p => dayDiff(p.paidDay, t.postedDate) <= DEPOSIT_DAYS)
    .sort((a, b) => b.paidDay.localeCompare(a.paidDay) || b.orderId - a.orderId).slice(0, DEPOSIT_MAX_ORDERS)
    .sort((a, b) => a.orderId - b.orderId);
  if (recent.length === 0) return bonusBuyer ? receiptOptions(open.filter(p => p.buyerId === g.buyerId && p.groupPaid), t.postedDate, A, g.buyerId, label, g.bonusCents) : [];
  const subs = subsetSums(recent.map(p => searchCents(p)), A, A, 2, DEPOSIT_MAX_OPTIONS).map(h => optionOf('subset', g.buyerId, h.idx.map(i => recent[i]), A, label));
  if (subs.length > 0 || !bonusBuyer) return subs;
  const byDay = receiptOptions(open.filter(p => p.buyerId === g.buyerId && p.groupPaid), t.postedDate, A, g.buyerId, label, g.bonusCents);
  return byDay.length > 0 ? byDay : bonusOptions(recent, A, g.buyerId, label, g.bonusCents);
}

/** Days a BuyingGroup deposit posts after the day its receipts were paid out. */
export const RECEIPT_PAYOUT_DAYS = 3;
const payoutGap = (p: MatchPayout, postedDate: string): number | null => (p.payoutDay ? dayDiff(p.payoutDay, postedDate) : null);

/**
 * BuyingGroup pays per receipt: a deposit is the orders' amounts paid out the same day plus 5 cents per receipt. Candidates are the
 * orders whose receipt was paid out 0-3 days before the deposit (Order.bgPayoutDay); the set whose open amounts plus 5 cents each
 * make the deposit. A bonus of 1-4 cents an order is a fallback when no set carries the full 5 (receipts shared by several orders).
 */
function receiptOptions(list: MatchPayout[], postedDate: string, A: number, buyerId: number | null, payment?: string, bgBonus = 0): DepositOption[] {
  const recent = list.filter(p => { const g = payoutGap(p, postedDate); return g != null && g >= 0 && g <= RECEIPT_PAYOUT_DAYS; })
    .sort((a, b) => (b.payoutDay ?? '').localeCompare(a.payoutDay ?? '') || b.orderId - a.orderId).slice(0, DEPOSIT_MAX_ORDERS)
    .sort((a, b) => a.orderId - b.orderId);
  if (recent.length === 0) return [];
  const hits = subsetSums(recent.map(p => searchCents(p)), A - bonusCap(recent, bgBonus), A - 1, 1, SUBSET_HIT_CAP + 1)
    .map(h => ({ h, b: A - h.sum }))
    .filter(x => x.b >= 1 && x.b <= bonusCap(x.h.idx.map(i => recent[i]), bgBonus));
  const full = hits.filter(x => x.b === bonusCap(x.h.idx.map(i => recent[i]), bgBonus));
  return (full.length > 0 ? full : hits)
    .sort((x, y) => x.h.idx.length - y.h.idx.length || x.b - y.b || x.h.key.localeCompare(y.h.key))
    .slice(0, DEPOSIT_MAX_OPTIONS)
    .map(x => {
      const orders = x.h.idx.map(i => recent[i]).sort((a, b) => a.orderId - b.orderId);
      return { how: 'bonus', buyerId, parts: orders.map(o => ({ orderId: o.orderId, cents: searchCents(o) })), totalCents: x.h.sum, shortfallCents: 0, bonusCents: x.b, byPayoutDay: true, ...(payment ? { payment } : {}) } satisfies DepositOption;
    });
}

/**
 * BuyingGroup's pre-scan bonus: the deposit is the orders' amounts plus a few cents (at most 5 per order). Subsets of `recent` whose
 * sum is A - b, 1 <= b <= 5 x orders, each order exact (no shortfall). Smallest bonus first, then fewest orders.
 */
function bonusOptions(recent: MatchPayout[], A: number, buyerId: number | null, payment?: string, bgBonus = 0): DepositOption[] {
  const vals = recent.map(p => searchCents(p));
  return subsetSums(vals, A - bonusCap(recent, bgBonus), A - 1, 1, SUBSET_HIT_CAP + 1)
    .map(h => ({ h, b: A - h.sum }))
    .filter(x => x.b >= 1 && x.b <= bonusCap(x.h.idx.map(i => recent[i]), bgBonus))
    .sort((x, y) => x.b - y.b || x.h.idx.length - y.h.idx.length || x.h.key.localeCompare(y.h.key))
    .slice(0, DEPOSIT_MAX_OPTIONS)
    .map(x => {
      const orders = x.h.idx.map(i => recent[i]).sort((a, b) => a.orderId - b.orderId);
      return { how: 'bonus', buyerId, parts: orders.map(o => ({ orderId: o.orderId, cents: searchCents(o) })), totalCents: x.h.sum, shortfallCents: 0, bonusCents: x.b, ...(payment ? { payment } : {}) } satisfies DepositOption;
    });
}

/** A stored payment with no order list (BG) that is exactly this deposit: same cents, 0-7 days after, from its buyer. */
function labeledPayment(t: MatchTxn, alias: number | null, groupPayments: MatchGroupPayment[]): MatchGroupPayment | null {
  const hits = groupPayments.filter(g => g.orders.length === 0 && g.amountCents === t.amountCents && g.buyerId != null
    && dayDiff(g.paidDay, t.postedDate) >= -GROUP_PAYMENT_EARLY_DAYS && dayDiff(g.paidDay, t.postedDate) <= GROUP_PAYMENT_DAYS && fromPaymentBuyer(g, alias, t.description));
  return hits.sort((a, b) => a.paidDay.localeCompare(b.paidDay) || a.id - b.id)[0] ?? null;
}

/**
 * Credits on a bank account that holds payouts (`depositAccountIds`) to open payouts, in this order, stopping at the first
 * step that finds something: a group's own payment of exactly this amount (see paymentOptions; 1 day early to 7 days late); one order exact (any age); all of one buyer's orders paid the same day, exact; a subset of
 * one buyer's orders paid in the 30 days before the deposit, exact (the 30 most recent orders at most); else a subset 0-3%
 * above the deposit (a near miss: the shortfall must be classified, so it is never auto; only for a payee tied to a buyer,
 * since across every buyer a near sum is a guess). `aliases` is token -> buyer id: a
 * known ACH payee narrows the search to that buyer's orders (never a generic channel, see genericPayee). Several options
 * means the user picks.
 */
export function suggestDeposits(
  txns: MatchTxn[], depositAccountIds: Set<number>, payouts: MatchPayout[], aliases: Map<string, number>, groupPayments: MatchGroupPayment[] = [],
  /** Buyers that pay BuyingGroup's pre-scan bonus (see bonusOptions). */
  bonusBuyerIds: Set<number> = new Set(),
): DepositSuggestion[] {
  const out: DepositSuggestion[] = [];
  // Kept for the one-to-one pass after the loop: the group payments each deposit could be (4-0), and the identical single orders (4a).
  const payCands = new Map<number, { s: DepositSuggestion; cands: { opt: DepositOption; day: string; id: number }[] }>();
  const singleCands = new Map<number, { s: DepositSuggestion; gaps: Map<number, number> }>();
  const openPayouts = payouts.filter(p => p.openCents > 0);
  const openBy = new Map(openPayouts.map(p => [p.orderId, p]));
  const allBy = new Map(payouts.map(p => [p.orderId, p]));
  // An order a group payment lists is paid by that payment: it matches a deposit only through it (4-0), never by an amount
  // that happens to fit (a single, a batch, a subset or a bonus guess), so a deposit is never put on another payment's orders.
  const listed = new Set(groupPayments.flatMap(g => g.orders.filter(o => o.cents > 0).map(o => o.orderId)));
  const guessable = openPayouts.filter(p => !listed.has(p.orderId));
  const buyerNames = new Map<number, string>();
  for (const x of [...payouts, ...groupPayments]) if (x.buyerId != null && x.buyerName) buyerNames.set(x.buyerId, x.buyerName);
  for (const t of txns) {
    if (!open(t) || t.amountCents <= 0 || !depositAccountIds.has(t.accountId)) continue;
    const tok = genericPayee(t.description) ? '' : payeeToken(t.description);
    const alias = tok ? aliases.get(tok) ?? null : null;
    // a stored payment with no order list (BG): the deposit is labeled as it, and only orders the group has paid are searched, by what it paid
    const label = labeledPayment(t, alias, groupPayments);
    const labeled = label != null ? searchLabeled(t, label, guessable, label.group === 'bg' || (label.buyerId != null && bonusBuyerIds.has(label.buyerId))) : [];
    if (labeled.length > 0) { out.push({ txnId: t.id, buyerId: label!.buyerId, aliased: true, fromGroup: true, options: labeled.slice(0, DEPOSIT_MAX_OPTIONS) }); continue; }
    // No alias, but the description names one buyer: only that buyer's orders (a CardCenter deposit is never put on a BFMR order).
    const named = alias == null ? namedBuyer(t.description, buyerNames) : null;
    const payee = alias ?? named;
    const pool = payee != null ? guessable.filter(p => p.buyerId === payee) : guessable;
    const A = t.amountCents;
    const done = (options: DepositOption[]) => { const s: DepositSuggestion = { txnId: t.id, buyerId: alias, aliased: alias != null, options: options.slice(0, DEPOSIT_MAX_OPTIONS) }; out.push(s); return s; };
    // 4-0. a group's payment of exactly this amount: its own orders, no guessing
    const paid = paymentOptions(t, alias, groupPayments, openBy, allBy);
    if (paid.length > 0) {
      const s: DepositSuggestion = { txnId: t.id, buyerId: paid[0].opt.buyerId, aliased: true, fromGroup: true, options: paid.slice(0, DEPOSIT_MAX_OPTIONS).map(c => c.opt) };
      out.push(s);
      payCands.set(t.id, { s, cands: paid });
      continue;
    }
    // 4a. one order, exact. Identical amounts are told apart below, by the day the group really paid each (see assignClosest).
    // Never an order paid after the deposit (a day's slack for a group whose record trails its transfer).
    const single = pool.filter(p => searchCents(p) === A && dayDiff(p.paidDay, t.postedDate) >= -GROUP_PAYMENT_EARLY_DAYS).sort((a, b) => a.orderId - b.orderId);
    if (single.length > 0) {
      const s = done(single.map(p => optionOf('single', p.buyerId, [p], A)));
      if (single.length > 1) singleCands.set(t.id, { s, gaps: new Map(single.filter(p => p.groupPaid).map(p => [p.orderId, dayDiff(p.paidDay, t.postedDate)] as const).filter(([, g]) => g >= -GROUP_PAYMENT_EARLY_DAYS && g <= DEPOSIT_DAYS)) });
      continue;
    }
    const byBuyer = new Map<number, MatchPayout[]>();
    for (const p of pool) if (p.buyerId != null && p.paidDay <= t.postedDate) (byBuyer.get(p.buyerId) ?? byBuyer.set(p.buyerId, []).get(p.buyerId)!).push(p);
    // 4b. all of one buyer's orders paid the same day
    const batches: DepositOption[] = [];
    for (const [buyerId, list] of [...byBuyer].sort((a, b) => a[0] - b[0])) {
      const days = new Map<string, MatchPayout[]>();
      for (const p of list) (days.get(p.paidDay) ?? days.set(p.paidDay, []).get(p.paidDay)!).push(p);
      for (const [, g] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (g.length >= 2 && g.reduce((a, p) => a + searchCents(p), 0) === A) batches.push(optionOf('batch', buyerId, g, A));
      }
    }
    if (batches.length > 0) { done(batches); continue; }
    // 4c. a subset of one buyer's orders paid in the 30 days before; 4d. near miss
    const hi = Math.floor(A * (100 + DEPOSIT_NEAR_PCT) / 100);
    const subsets: DepositOption[] = [];
    const near: { opt: DepositOption; sum: number }[] = [];
    for (const [buyerId, list] of [...byBuyer].sort((a, b) => a[0] - b[0])) {
      const recent = list.filter(p => dayDiff(p.paidDay, t.postedDate) <= DEPOSIT_DAYS)
        .sort((a, b) => b.paidDay.localeCompare(a.paidDay) || b.orderId - a.orderId).slice(0, DEPOSIT_MAX_ORDERS)
        .sort((a, b) => a.orderId - b.orderId);
      if (recent.length === 0) continue;
      const vals = recent.map(p => searchCents(p));
      for (const h of subsetSums(vals, A, A, 2, DEPOSIT_MAX_OPTIONS)) subsets.push(optionOf('subset', buyerId, h.idx.map(i => recent[i]), A));
      if (alias != null && A < hi) for (const h of subsetSums(vals, A + 1, hi, 1, 3)) near.push({ opt: optionOf('near', buyerId, h.idx.map(i => recent[i]), A), sum: h.sum });
    }
    if (subsets.length > 0) { done(subsets); continue; }
    // 4c'. BuyingGroup's pre-scan bonus: the orders plus a few cents. After the exact searches, before the near misses.
    if (alias != null && bonusBuyerIds.has(alias)) {
      const list = byBuyer.get(alias) ?? [];
      const byDay = receiptOptions(pool.filter(p => p.buyerId === alias), t.postedDate, A, alias);
      if (byDay.length > 0) { done(byDay); continue; }
      const recent = list.filter(p => dayDiff(p.paidDay, t.postedDate) <= DEPOSIT_DAYS)
        .sort((a, b) => b.paidDay.localeCompare(a.paidDay) || b.orderId - a.orderId).slice(0, DEPOSIT_MAX_ORDERS)
        .sort((a, b) => a.orderId - b.orderId);
      const bonus = bonusOptions(recent, A, alias);
      if (bonus.length > 0) { done(bonus); continue; }
    }
    if (near.length > 0) done(near.sort((a, b) => a.sum - b.sum).map(n => n.opt).slice(0, 3));
  }
  // One-to-one across the open deposits: a payment (or an order) is for one deposit, the closest in date.
  const byTxn = new Map(txns.map(t => [t.id, t]));
  const payAssign = assignClosest(new Map([...payCands].map(([id, c]) => [id, c.cands.map(x => ({ key: x.id, gap: dayDiff(x.day, byTxn.get(id)!.postedDate) }))])));
  for (const [id, { s, cands }] of payCands) {
    const a = payAssign.get(id);
    if (!a) continue;
    s.options = cands.filter(c => a.keys.includes(c.id)).map(c => c.opt);
    if (a.contested) delete s.fromGroup; // two deposits and one payment: neither can claim it
  }
  const singleAssign = assignClosest(new Map([...singleCands].map(([id, c]) => [id, [...c.gaps].map(([key, gap]) => ({ key, gap }))])));
  for (const [id, { s }] of singleCands) {
    const a = singleAssign.get(id);
    if (!a) continue;
    s.options = s.options.filter(o => a.keys.includes(o.parts[0].orderId));
  }
  return out;
}

/** An option the user need not look at: a known payee, exactly one option, exact, and not a near miss. */
export function depositAutoOption(s: Extract<Suggestion, { kind: 'deposit' }>): DepositOption | null {
  if (!s.aliased || s.options.length !== 1) return null;
  const o = s.options[0];
  if (o.how === 'payment') return o; // the group's own payment: any fee shows as a shortfall to classify
  return o.how !== 'near' && o.shortfallCents === 0 ? o : null;
}

/** Days a certain deposit may land after the day the group paid its orders (and 1 before, for payments stored with the received day). */
export const CERTAIN_DEPOSIT_DAYS = 30;

/**
 * An option that needs neither autoMatch nor a group payment record: a known payee, exactly one option, exact (a payment, one
 * order, a batch or a BuyingGroup bonus; never a near miss, never a shortfall, never a subset: one subset that adds up is
 * still a guess at which orders were paid), every order paid by the group itself
 * (`groupPaid`, a real paid day) 0-30 days before the deposit, and none of its orders in another open deposit's options (`contended`).
 */
export function certainDepositOption(
  s: Extract<Suggestion, { kind: 'deposit' }>, postedDate: string, payouts: Map<number, MatchPayout>, contended: (orderId: number) => boolean,
): DepositOption | null {
  if (!s.aliased || s.options.length !== 1) return null;
  const o = s.options[0];
  if (o.how === 'near' || o.how === 'subset' || o.shortfallCents !== 0 || o.parts.length === 0) return null;
  for (const p of o.parts) {
    const m = payouts.get(p.orderId);
    if (!m || m.groupPaid !== true || contended(p.orderId)) return null;
    if (o.byPayoutDay) {
      const g = payoutGap(m, postedDate);
      if (g == null || g < 0 || g > RECEIPT_PAYOUT_DAYS) return null;
      continue;
    }
    const gap = dayDiff(m.paidDay, postedDate);
    if (gap < -GROUP_PAYMENT_EARLY_DAYS || gap > CERTAIN_DEPOSIT_DAYS) return null;
  }
  return o;
}

// ---- all rules, in order ----

export type Suggestion =
  | { kind: 'transfer'; txnId: number }
  /** A debit paying a card whose own payment row is not imported (bank/cardPayments.ts). `before`: dated before that card's history. */
  | { kind: 'card_payment'; accountId: number; before: boolean; personalTxnId?: number }
  /** An open credit on a card that looks like the card side of a debit already linked as a card payment: a warning, no buttons. */
  | { kind: 'card_side'; paymentTxnId: number }
  | { kind: 'order'; orderIds: number[]; /** Charged after the usual window (suggestLateCharges): offered, never auto-accepted. */ late?: boolean;
      /** The description carries the one order's number (Walmart's descriptor does): see orderNumberAutoPicks. */ byNumber?: boolean }
  /** The charge for a Darkbloom purchase (an order marked Darkbloom): linked as a Darkbloom cost, not an order charge. */
  | { kind: 'darkbloom_cost'; orderIds: number[]; exact: boolean }
  /** The charge for a blocked order (personal, or a Darkbloom buy never imported as resell): linked Personal, remembering the order. */
  | { kind: 'personal_order'; orderIds: number[]; numbers: (string | null)[]; exact: boolean }
  /** Several charges for one order. `subsets` are alternatives (more than one means the user picks). `amounts`: txnId -> cents. */
  | { kind: 'split'; orderId: number; subsets: number[][]; amounts: Record<number, number> }
  /** A whole store receipt (suggestReceiptCharges): `orderCents` to the order, `personalCents` Personal. `certain` links without asking. */
  | { kind: 'receipt_split'; orderId: number; orderCents: number; personalCents: number; certain: boolean; from: 'total' | 'warehouse'; bare?: true }
  /** A refund; `partial` when the credit is only part of what is left of that return's refund. */
  | { kind: 'refund'; returns: { returnId: number; orderId: number; partial: boolean }[] }
  /** A charge and the refund of it on the same card (the other row). */
  | { kind: 'pair'; txnId: number }
  /** A credit that refunds a cancelled order's charge that was linked before the cancel (several orders: the user picks). */
  | { kind: 'cancel_refund'; orders: { orderId: number; darkbloom: boolean }[] }
  /** A credit that clears cashback receivables: several options means the user picks one. */
  | { kind: 'cashback'; portal: boolean; options: CashbackOption[] }
  /** A credit that clears undeposited payouts. `aliased`: the payee is a known buyer (needed to auto-accept). */
  | { kind: 'deposit'; buyerId: number | null; aliased: boolean; fromGroup?: boolean; options: DepositOption[] }
  /**
   * Nothing to accept: a charge that fits an order by amount but names another order (`number`). `orderId`: that order when it is
   * in the tracker (already linked to another row, so one of the two links is wrong), null when it is not.
   */
  | { kind: 'named_order'; orderId: number | null; number: string; fitOrderId: number; linked?: boolean }
  /** A Costco charge whose warehouse receipt no order has. Gift cards on it: nothing to accept (the order is missing). None: Accept links it Personal. */
  | { kind: 'costco_receipt'; day: string; gifts: { name: string; cents: number }[] }
  /** A row like earlier ones the user marked Personal (same account, sign and description): `txnId` is one of them. Accept links it Personal. */
  | { kind: 'personal_like'; txnId: number; count: number };

export type MatchExtras = {
  returns?: MatchReturn[]; takenReturnIds?: Set<number>; recvs?: MatchRecv[]; cancelled?: MatchCancelled[];
  /** Deposits: ids of bank accounts that can hold payouts, open payouts, and payee aliases (token -> buyer id). */
  depositAccountIds?: Set<number>; payouts?: MatchPayout[]; aliases?: Map<string, number>; groupPayments?: MatchGroupPayment[];
  /** Orders marked as Darkbloom purchases (not in `orders`): their card charge is suggested as a Darkbloom cost. */
  darkbloomOrders?: MatchOrder[];
  /** Blocked orders (address pattern, not Darkbloom): their card charge is suggested as Personal for that order. */
  blockedOrders?: MatchOrder[];
  /** Buyers whose deposits can carry BuyingGroup's pre-scan bonus. */
  bonusBuyerIds?: Set<number>;
  /** Receipt photos' TOTALs on resell orders: a charge of a whole receipt is split, the order's part and the rest Personal. */
  receipts?: MatchReceipt[];
  /** Warehouse receipts the extension read that belong to no order, with their gift card lines. */
  strayReceipts?: StrayReceipt[];
};

/**
 * Order charges certain enough to link without asking: the description carries the one order's number, the charge is
 * not late, and no other open row is offered that order. Returns txnId -> orderId.
 */
export function orderNumberAutoPicks(sug: Map<number, Suggestion>): Map<number, number> {
  const claims = new Map<number, number>();
  for (const sg of sug.values()) if (sg.kind === 'order') for (const o of sg.orderIds) claims.set(o, (claims.get(o) ?? 0) + 1);
  const out = new Map<number, number>();
  for (const [id, sg] of sug) {
    if (sg.kind !== 'order' || !sg.byNumber || sg.late || sg.orderIds.length !== 1 || claims.get(sg.orderIds[0]) !== 1) continue;
    out.set(id, sg.orderIds[0]);
  }
  return out;
}

/**
 * Run the rules in order; a transaction claimed by one rule is not offered to the next. Returns txnId -> suggestion.
 * (Deposits come after these; user rules run on what is left, see matchRules.)
 */
export function suggestAll(
  txns: MatchTxn[], accounts: MatchAccount[], orders: MatchOrder[], cardLastFours: CardLastFours,
  takenOrderIds: Set<number> = new Set(), extras: MatchExtras = {},
): Map<number, Suggestion> {
  const out = new Map<number, Suggestion>();
  const left = () => txns.filter(t => !out.has(t.id));
  // 1. transfers
  for (const p of suggestTransfers(txns, accounts)) {
    out.set(p.aId, { kind: 'transfer', txnId: p.bId });
    out.set(p.bId, { kind: 'transfer', txnId: p.aId });
  }
  // 2-. charge -> Darkbloom purchase (same amount and date window as an order charge; an order already covered is skipped)
  if (extras.darkbloomOrders?.length) {
    for (const s of suggestCharges(left(), accounts, extras.darkbloomOrders, cardLastFours, new Set(extras.darkbloomOrders.filter(orderCovered).map(o => o.id)))) {
      out.set(s.txnId, { kind: 'darkbloom_cost', orderIds: s.candidates.map(c => c.orderId), exact: s.candidates.every(c => c.exact) });
    }
  }
  // 2-r. a charge that is a whole receipt's TOTAL: the order's part, the rest Personal (before 2a: the receipt says so).
  // An order a certain receipt split takes is not offered to another row.
  const receiptTaken = new Set(takenOrderIds);
  if (extras.receipts?.length) {
    for (const r of suggestReceiptCharges(left(), accounts, orders, extras.receipts, cardLastFours, takenOrderIds, 'total')) {
      out.set(r.txnId, { kind: 'receipt_split', orderId: r.orderId, orderCents: r.orderCents, personalCents: r.personalCents, certain: r.certain, from: r.from, ...(r.bare ? { bare: true as const } : {}) });
      if (r.certain) receiptTaken.add(r.orderId);
    }
  }
  // 2a. charge -> order, 1:1
  const orderById = new Map(orders.map(o => [o.id, o])), txnById = new Map(txns.map(t => [t.id, t]));
  const namedOther = new Map<number, MatchOrder>();
  for (const s of suggestCharges(left(), accounts, orders, cardLastFours, receiptTaken, namedOther)) {
    const ids = s.candidates.map(c => c.orderId);
    const byNumber = ids.length === 1 && orderNumberHit(orderById.get(ids[0])?.orderNumber ?? null, txnById.get(s.txnId)!.description);
    out.set(s.txnId, byNumber ? { kind: 'order', orderIds: ids, byNumber: true } : { kind: 'order', orderIds: ids });
  }
  // 2a-. charge -> blocked order (after normal orders: a real resell order of that amount wins)
  if (extras.blockedOrders?.length) {
    const byNum = new Map(extras.blockedOrders.map(o => [o.id, o.orderNumber]));
    for (const s of suggestCharges(left(), accounts, extras.blockedOrders, cardLastFours, new Set(extras.blockedOrders.filter(orderCovered).map(o => o.id)))) {
      out.set(s.txnId, { kind: 'personal_order', orderIds: s.candidates.map(c => c.orderId), numbers: s.candidates.map(c => byNum.get(c.orderId) ?? null), exact: s.candidates.every(c => c.exact) });
    }
  }
  const suggestedOrders = new Set<number>();
  for (const s of out.values()) if (s.kind === 'order') for (const id of s.orderIds) suggestedOrders.add(id);
  // 2b. split shipments (an order already offered a 1:1 charge is left to that)
  const byId = new Map(txns.map(t => [t.id, t]));
  const noSplit = new Set([...takenOrderIds, ...suggestedOrders]);
  for (const s of suggestSplits(left(), accounts, orders, cardLastFours, noSplit)) {
    const amounts: Record<number, number> = {};
    for (const sub of s.subsets) for (const id of sub) amounts[id] = -byId.get(id)!.amountCents;
    for (const sub of s.subsets) for (const id of sub) {
      const prev = out.get(id);
      if (!prev) out.set(id, { kind: 'split', orderId: s.orderId, subsets: s.subsets, amounts });
    }
  }
  // 2c. late charges: exact amount and shop, 8-21 days after the order, for charges nothing above claimed
  const offered = new Set([...takenOrderIds, ...suggestedOrders]);
  for (const v of out.values()) if (v.kind === 'split') offered.add(v.orderId);
  for (const s of suggestLateCharges(left(), accounts, orders, cardLastFours, offered)) {
    out.set(s.txnId, { kind: 'order', orderIds: s.candidates.map(c => c.orderId), late: true });
  }
  // 2d. a Costco warehouse charge with no TOTAL read: the receipt from that warehouse 0-3 days before, its part and the rest Personal
  for (const v of out.values()) if (v.kind === 'order' || v.kind === 'receipt_split') for (const id of v.kind === 'order' ? v.orderIds : [v.orderId]) offered.add(id);
  for (const r of suggestReceiptCharges(left(), accounts, orders, [], cardLastFours, offered, 'warehouse')) {
    out.set(r.txnId, { kind: 'receipt_split', orderId: r.orderId, orderCents: r.orderCents, personalCents: r.personalCents, certain: r.certain, from: r.from, ...(r.bare ? { bare: true as const } : {}) });
  }
  // 2e. a charge left out of an order it fitted because it names another order: say which, so the wrong link can be found
  for (const [txnId, fit] of namedOther) {
    const t = txnById.get(txnId);
    if (!t || out.has(txnId)) continue;
    const named = orders.find(o => o.id !== fit.id && retailerHit(o.platform, t.description) && orderNumberHit(o.orderNumber, t.description));
    const run = orderNumberRuns(fit.orderNumber, t.description)[0];
    const width = (fit.orderNumber ?? '').replace(/\D/g, '').length;
    const linked = named != null && (takenOrderIds.has(named.id) || orderCovered(named));
    out.set(txnId, { kind: 'named_order', orderId: named?.id ?? null, number: named?.orderNumber ?? run.slice(0, width), fitOrderId: fit.id, ...(linked ? { linked: true } : {}) });
  }
  // 2f. a Costco warehouse charge whose receipt was read but is on no order: say what the receipt has. One receipt to one row only.
  const strays = left().filter(open).flatMap(t => (extras.strayReceipts ?? []).filter(r => {
    const d = dayDiff(r.day, t.postedDate);
    return r.totalCents === -t.amountCents && r.warehouse === costcoWarehouseOf(t.description) && d >= 0 && d <= WAREHOUSE_CHARGE_MAX_DAYS;
  }).map(r => ({ t, r })));
  for (const { t, r } of strays) {
    if (strays.filter(s => s.t === t || s.r === r).length === 1) out.set(t.id, { kind: 'costco_receipt', day: r.day, gifts: r.gifts });
  }
  // 3a. refunds to returns
  for (const s of suggestRefunds(left(), accounts, extras.returns ?? [], cardLastFours, extras.takenReturnIds)) {
    out.set(s.txnId, { kind: 'refund', returns: s.candidates });
  }
  // 3b. charge-and-refund pairs
  for (const p of suggestPairs(left(), accounts)) {
    out.set(p.chargeId, { kind: 'pair', txnId: p.refundId });
    out.set(p.refundId, { kind: 'pair', txnId: p.chargeId });
  }
  // 3c. refunds of cancelled orders whose charge was linked before the cancel
  for (const c of suggestCancelRefunds(left(), accounts, extras.cancelled ?? [])) {
    out.set(c.txnId, { kind: 'cancel_refund', orders: c.orders });
  }
  // 4. deposits to payouts
  if (extras.depositAccountIds && extras.payouts) {
    for (const d of suggestDeposits(left(), extras.depositAccountIds, extras.payouts, extras.aliases ?? new Map(), extras.groupPayments ?? [], extras.bonusBuyerIds)) {
      // The one-to-one pass can leave a deposit with no option (its payment went to a closer deposit): no suggestion.
      if (!d.options.length) continue;
      out.set(d.txnId, { kind: 'deposit', buyerId: d.buyerId, aliased: d.aliased, ...(d.fromGroup ? { fromGroup: true } : {}), options: d.options });
    }
  }
  // 5. cashback credits on a card
  for (const c of suggestCashbackCredits(left(), accounts, extras.recvs ?? [], cardLastFours)) {
    if (!c.options.length) continue;
    out.set(c.txnId, { kind: 'cashback', portal: false, options: c.options });
  }
  return out;
}
