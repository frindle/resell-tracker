// Desired-state posting for orders. Pure: given an order's current state (plus
// the dates its events were first seen), compute the journal entries it should
// have, keyed by sourceKey. The reconciler diffs that against what is posted.
//
// Sales tax: P0 posts `cost` as-is (see the spec); no separate tax line.
import { formatOrderDateIso, orderDay as calendarDay } from '../formatOrderDate.ts';
import { cents } from './money.ts';
import { expectedChargeCents } from './match.ts';
import { laDay, dayBefore } from './dates.ts';
import type { Business, LineInput } from './types.ts';
import type { DesiredEntry } from './desired.ts';
import { submittedShare } from '../giftCardShare.ts';
import { keptCashback, type CashbackMoney } from '../orderPnl.ts';

export type GiftCardForBooks = {
  /** Face value; sets the submitted share of the order (lib/giftCardShare.ts). */
  value?: number | null;
  ccSubmittedAt: Date | string | null;
  ccPaymentStatus: string | null;
  ccPaymentDueAt: Date | string | null;
};

export type ReturnForBooks = {
  id: number;
  status: string;
  quantity: number;
  refundAmount: number | null;
  refundedAt?: Date | string | null;
};

export type OrderForBooks = {
  id: number;
  platform: string;
  orderDate: Date | string;
  cost: number;
  shippingCost: number;
  insuranceCost?: number | null;
  returnedCost?: number | null;
  salePrice: number | null;
  salePriceSynced?: boolean;
  buyerId: number | null;
  cardId: number | null;
  cashbackAmount: number;
  portalCashback: number | null;
  amexOfferDollars: number | null;
  /** Costco Executive reward (lib/costcoReward.ts); a credit like cashback. */
  memberReward?: number | null;
  /** The card's rate and the No-Rush bonus, only for keptCashback. */
  card?: CashbackMoney['card'];
  noRushBonusPercent?: number | null;
  delayedShipping?: boolean;
  bgPaidAmount: number | null;
  /** Order.paidBy: a person pays the user for this order (their credit is linked by hand), not the buyer group. */
  paidBy?: string | null;
  bfmrStatus: string | null;
  lost: boolean;
  cancelled: boolean;
  ignoredByRule: boolean;
  giftCards: GiftCardForBooks[];
  returns: ReturnForBooks[];
  /** BfmrReservation.datePaid of a linked reservation, when one exists. */
  bfmrPaidAt?: Date | string | null;
  /** The day BuyingGroup credited the order (Order.bgPaidAt). Only deposit matching reads it (see realEventDate). */
  bgPaidAt?: Date | string | null;
  /** A paid BuyingGroup claim (lost / damaged package), Order.bgClaimPaidAmount / bgClaimPaidAt (lib/bgClaimsRun.ts). Separate from bgPaidAmount. */
  bgClaimPaidAmount?: number | null;
  /** 'YYYY-MM-DD', as stored. */
  bgClaimPaidAt?: string | null;
  /** Sales tax and pre-tax subtotal as imported (both known means the charge is exactly their sum plus extras). */
  taxAmount?: number | null;
  subtotalAmount?: number | null;
  /** Sum of the order's `order_charge` bank links, in cents. Only set when bank posting is on; it fills the tax gap. */
  chargeCents?: number | null;
};

const asMatchOrder = (o: OrderForBooks) => ({
  id: o.id, platform: o.platform, orderNumber: null, orderDate: '', cardId: o.cardId, cost: o.cost, shippingCost: o.shippingCost,
  insuranceCost: o.insuranceCost ?? 0, taxAmount: o.taxAmount ?? null, subtotalAmount: o.subtotalAmount ?? null, cancelled: o.cancelled,
});

/**
 * The tax fill: when the order's tax is unknown and the card charges linked to it fall inside the tax window, the
 * purchase uses what was actually charged instead of the cost as entered. Null when the fill does not apply
 * (no links, tax known, or the charge is outside the window).
 */
export function taxFillCents(o: OrderForBooks): number | null {
  if (o.chargeCents == null || o.chargeCents <= 0) return null;
  const e = expectedChargeCents(asMatchOrder(o));
  if (e.exact || o.chargeCents < e.min || o.chargeCents > e.max) return null;
  return o.chargeCents;
}

/** An order whose tax is known and whose linked charges still differ from it: listed for review, never changes the books. */
export function chargeDifference(o: OrderForBooks): number | null {
  if (o.chargeCents == null || o.chargeCents <= 0) return null;
  const e = expectedChargeCents(asMatchOrder(o));
  return e.exact && o.chargeCents !== e.min ? o.chargeCents - e.min : null;
}

export type OrderCtx = {
  goLive: string; // 'YYYY-MM-DD'
  now: Date;
  /** event -> 'YYYY-MM-DD' (already stamped) */
  events: Map<string, string>;
  /** Inventory the opening entry carried for this order, if any. */
  openingInv?: number | null;
};

export const KNOWN_REFUND = '[known:refund]';
export const KNOWN_SHORTFALL = '[known:shortfall]';
export const isKnownTag = (memo: string | null | undefined) => !!memo && memo.startsWith('[known:');

const BIZ: Business = 'resell';

export function isGiftCardOrder(o: Pick<OrderForBooks, 'platform' | 'giftCards'>): boolean {
  return o.giftCards.length > 0 || /gift|cardcenter|mgcp/i.test(o.platform);
}

const toTime = (v: Date | string | null | undefined) => (v == null ? null : new Date(v).getTime());

/**
 * CardCenter payment counts as received when Sent or Completed (CardCenter has paid it; the deposit often lands before its
 * scheduled day), or Waiting past its due date.
 */
export function giftPaymentReceived(o: Pick<OrderForBooks, 'giftCards'>, now: Date): boolean {
  const submitted = o.giftCards.filter(c => c.ccSubmittedAt != null);
  if (submitted.length === 0) return false;
  return submitted.every(c => {
    if (c.ccPaymentStatus === 'Completed' || c.ccPaymentStatus === 'Sent') return true;
    const due = toTime(c.ccPaymentDueAt);
    return c.ccPaymentStatus === 'Waiting' && due != null && due <= now.getTime();
  });
}

/** Share of a gift card order's cards sent before `day`, by face value. */
export function sentBefore(cards: readonly GiftCardForBooks[], day: string): number {
  return submittedShare(cards.map(c => ((dayOfDate(c.ccSubmittedAt) ?? '') < day ? c : { ...c, ccSubmittedAt: null })));
}

// Resell orders post on their Los Angeles day (a date-only order keeps its stored day).
// Darkbloom purchases are not orders and keep their UTC days (lib/books/bank/service.ts).
export function orderDay(o: Pick<OrderForBooks, 'orderDate'>): string {
  const d = o.orderDate instanceof Date ? o.orderDate : new Date(o.orderDate);
  return isNaN(d.getTime()) ? formatOrderDateIso(o.orderDate) : calendarDay(d);
}

/** The gift card rows as the books read them. Keeps `value`, which sets the submitted share (lib/giftCardShare.ts). */
export function giftCardsForBooks(rows: readonly GiftCardForBooks[]): GiftCardForBooks[] {
  return rows.map(g => ({ value: g.value, ccSubmittedAt: g.ccSubmittedAt, ccPaymentStatus: g.ccPaymentStatus, ccPaymentDueAt: g.ccPaymentDueAt }));
}

/** Marked paid by hand with no amount: sold and paid at the sale price, as every other screen counts it (lib/orderPnl.ts). A paid claim settles it by itself. */
export const paidByHand = (o: OrderForBooks) => !!o.salePriceSynced && o.bgPaidAmount == null && !((o.bgClaimPaidAmount ?? 0) > 0);

export type OrderState = { sold: boolean; paid: boolean; finalPay: boolean; lost: boolean };

/**
 * `events` is what the reconciler has already stamped. Once a gift card order with a sale price has its 'sold' / 'paid'
 * stamp it stays sold / paid: a new batch of cards still Waiting must not reverse a sale and payout that already posted.
 */
export function orderState(o: OrderForBooks, now: Date, events?: ReadonlyMap<string, string>): OrderState {
  if (o.paidBy) {
    const sold = o.salePrice != null;
    const paid = sold && o.bgPaidAmount != null;
    return { sold, paid, finalPay: paid, lost: o.lost && !sold };
  }
  const gift = isGiftCardOrder(o);
  const giftDone = gift && giftPaymentReceived(o, now);
  const keeps = gift && o.salePrice != null;
  const heldSold = keeps && !!events?.has('sold');
  const heldPaid = keeps && !!events?.has('paid');
  const byHand = paidByHand(o);
  const amount = o.bgPaidAmount != null && (o.bgPaidAmount > 0 || !!o.salePriceSynced); // $0 on an open order: nothing came in yet
  const sold = o.salePrice != null && (!gift || giftDone || heldSold || byHand);
  const status = (o.bfmrStatus ?? '').toLowerCase();
  const paid = sold && (giftDone || heldPaid || byHand || amount || status === 'paid');
  const finalPay = paid && (giftDone || heldPaid || !!o.salePriceSynced || status === 'paid' || status === 'complete' || status === 'completed');
  return { sold, paid, finalPay, lost: o.lost && !sold };
}

/** Events that are true right now; the reconciler stamps new ones with today's date. */
export function eventsReached(o: OrderForBooks, now: Date, events?: ReadonlyMap<string, string>): string[] {
  if (o.cancelled || o.ignoredByRule) return [];
  const st = orderState(o, now, events);
  const out: string[] = [];
  if (st.sold) out.push('sold');
  if (st.paid) out.push('paid');
  if (st.lost) out.push('lost');
  for (const r of o.returns) if (r.status === 'refunded') out.push(`refunded:${r.id}`);
  return out;
}

export function stampDate(now: Date): string {
  return laDay(now);
}

const dayOfDate = (v: Date | string | null | undefined): string | null => {
  if (v == null) return null;
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : laDay(t);
};

/** Real dates the data holds for an event (never updatedAt). Earliest wins. */
export function realEventDate(o: OrderForBooks, event: string, opts: { deposit?: boolean } = {}): string | null {
  const c: (string | null)[] = [];
  if (event.startsWith('refunded:')) {
    const r = o.returns.find(x => x.id === Number(event.slice(9)));
    c.push(dayOfDate(r?.refundedAt));
  } else if (event === 'sold') {
    for (const g of o.giftCards) c.push(dayOfDate(g.ccSubmittedAt));
  } else if (event === 'paid') {
    for (const g of o.giftCards) c.push(dayOfDate(g.ccPaymentDueAt));
    c.push(dayOfDate(o.bfmrPaidAt));
    // BG's credit day counts for deposit matching only: the books' stamps (opening, reconcile) keep their go-live inference.
    if (opts.deposit) c.push(dayOfDate(o.bgPaidAt));
  }
  const real = c.filter((x): x is string => x != null).sort();
  return real[0] ?? null;
}

export type Stamp = { date: string; inferred: boolean };

/**
 * The date a newly seen event is stamped with: the best real date, clamped to [order date, today].
 * No real date: an order dated before go-live counts as before go-live (go-live minus a day, inferred);
 * otherwise today. If an opening entry already carried the order as inventory, the event happened after it:
 * never before go-live.
 */
export function bestEventDate(o: OrderForBooks, event: string, ctx: { goLive: string; now: Date; hasOpening: boolean; deposit?: boolean }): Stamp {
  const today = stampDate(ctx.now);
  const od = orderDay(o);
  const pre = od < ctx.goLive;
  let real = realEventDate(o, event, { deposit: ctx.deposit });
  if (real != null) {
    if (real < od) real = od;
    if (real > today) real = today;
  }
  if (pre && ctx.hasOpening) {
    const d = real ?? today;
    return { date: d < ctx.goLive ? ctx.goLive : d, inferred: false };
  }
  if (real != null) return { date: real, inferred: false };
  if (pre) return { date: dayBefore(ctx.goLive), inferred: true };
  return { date: today, inferred: false };
}

/**
 * The day an order counts as paid for deposit matching (the matcher needs paidDay <= the deposit's date, and keeps batches to the
 * 30 days before it). Order of preference:
 *   1. a stamped 'paid' event that is a real date (not inferred);
 *   2. a real date the data holds (BG credit day, CardCenter due day, BFMR paid day), clamped to [order date, today]; this beats an
 *      inferred stamp, which is only go-live minus a day and would sit after every deposit made before go-live;
 *   3. no real date at all: an inferred stamp or an order dated before go-live would land on go-live minus a day, so use the order
 *      date instead: the order cannot have been paid before it was placed, and any later deposit may then match it;
 *   4. otherwise today (an order after go-live with nothing to go on).
 * The books' own stamps (opening, reconcile) are untouched; this only changes what the matcher sees.
 */
export function depositPaidDay(o: OrderForBooks, stamp: { date: string; inferred: boolean } | undefined, ctx: { goLive: string; now: Date }): string {
  if (stamp && !stamp.inferred) return stamp.date;
  const best = bestEventDate(o, 'paid', { ...ctx, hasOpening: false, deposit: true });
  if (!best.inferred) return best.date;
  return orderDay(o);
}

export type CashbackObs = { seq: number; date: string; cb: number; pc: number; ax: number };
// Stamps made while the Costco reward was netted carry a fifth field. It is still read (so old stamps parse) but ignored:
// Costco Cash is a store credit, like points, and is not in the books.
const CB_RE = /^cb:(\d+):(-?\d+):(-?\d+):(-?\d+)(?::(-?\d+))?$/;

/** Cashback totals as observed over time (stamped as events `cb:<seq>:<cb>:<pc>:<ax>`, old ones may end in a retired `:<mr>`), oldest first. */
export function cashbackObs(events: Map<string, string>): CashbackObs[] {
  const out: CashbackObs[] = [];
  for (const [k, date] of events) {
    const m = CB_RE.exec(k);
    if (m) out.push({ seq: Number(m[1]), date, cb: Number(m[2]), pc: Number(m[3]), ax: Number(m[4]) });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Index of the observation the opening entry carries for a pre-go-live order: the last one seen before go-live
 * (the go-live baseline stamp is dated the day before, so this is at least 0). Later observations are deltas.
 */
export function cashbackBaselineIdx(obs: CashbackObs[], goLive: string): number {
  let idx = 0;
  obs.forEach((x, i) => { if (x.date < goLive) idx = i; });
  return idx;
}

/** Card, portal and Amex credits in cents, less what a return takes back: the same amounts analytics counts (lib/orderPnl.ts). */
export const cbTriple = (o: CashbackMoney & Pick<OrderForBooks, 'amexOfferDollars'>) => {
  const kept = keptCashback(o);
  return { cb: cents(kept.card), pc: cents(kept.portal), ax: cents(o.amexOfferDollars) };
};

/**
 * A new cashback observation to stamp when the totals differ from the last one seen (null otherwise).
 * First sight: orders before go-live get a baseline dated go-live minus a day (the opening carries it);
 * later orders are dated the order date when the order is new to the books, else today (cashback that shows up on an
 * order already posted is a change observed now, never a rewrite of the order's month); also today when already sold. Changes are dated today.
 */
export function nextCashbackStamp(
  o: OrderForBooks, events: Map<string, string>, ctx: { goLive: string; now: Date; isNew?: boolean },
): { event: string; date: string; inferred: boolean } | null {
  if (o.cancelled || o.ignoredByRule) return null;
  const obs = cashbackObs(events);
  const cur = cbTriple(o);
  const pre = orderDay(o) < ctx.goLive;
  const name = (seq: number) => `cb:${seq}:${cur.cb}:${cur.pc}:${cur.ax}`;
  if (obs.length === 0) {
    if (!pre && cur.cb === 0 && cur.pc === 0 && cur.ax === 0) return null;
    if (pre) return { event: name(0), date: dayBefore(ctx.goLive), inferred: true };
    const sold = events.has('sold');
    return { event: name(0), date: sold || ctx.isNew === false ? stampDate(ctx.now) : orderDay(o), inferred: false };
  }
  const last = obs[obs.length - 1];
  if (last.cb === cur.cb && last.pc === cur.pc && last.ax === cur.ax) return null;
  return { event: name(last.seq + 1), date: stampDate(ctx.now), inferred: false };
}

/**
 * Each non-rejected return's share of Order.returnedCost, summing to exactly the total. Weights follow
 * returnedCostFor (lib/orderReturns.ts): the refund amount for a return that has one, else the per-unit cost
 * times its quantity, where the per-unit cost is what is left of returnedCost over the in-flight units.
 * Falls back to a quantity split when no weight is known.
 */
export function returnShares(o: OrderForBooks): Map<number, number> {
  const R = cents(o.returnedCost);
  const live = o.returns.filter(r => r.status !== 'rejected' && r.status !== 'cancelled').sort((a, b) => a.id - b.id);
  const out = new Map<number, number>();
  if (live.length === 0) return out;
  const qty = (r: ReturnForBooks) => Math.max(r.quantity, 0);
  const refundedC = live.reduce((s, r) => s + (r.refundAmount != null ? cents(r.refundAmount) : 0), 0);
  const inflightQty = live.reduce((s, r) => s + (r.refundAmount == null ? qty(r) : 0), 0);
  const perUnit = inflightQty > 0 ? Math.max(R - refundedC, 0) / inflightQty : 0;
  let weights = live.map(r => (r.refundAmount != null ? cents(r.refundAmount) : perUnit * qty(r)));
  let W = weights.reduce((s, w) => s + w, 0);
  if (W <= 0) { weights = live.map(qty); W = weights.reduce((s, w) => s + w, 0); }
  if (W <= 0) return out;
  let cum = 0;
  let prev = 0;
  live.forEach((r, i) => {
    cum += weights[i];
    const upTo = Math.round((R * cum) / W);
    out.set(r.id, upTo - prev);
    prev = upTo;
  });
  return out;
}

function line(account: string, amountCents: number, orderId: number, memo?: string): LineInput {
  return { account, amountCents, orderId, business: BIZ, memo: memo ?? null };
}

/** The entries this order should have right now. Empty for cancelled / ignored orders. */
export function desiredOrderEntries(o: OrderForBooks, ctx: OrderCtx): DesiredEntry[] {
  if (o.cancelled || o.ignoredByRule) return [];
  const out: DesiredEntry[] = [];
  const st = orderState(o, ctx.now, ctx.events);
  const gift = isGiftCardOrder(o);
  const inv = gift ? 'inventory_giftcards' : 'inventory_goods';
  const cogs = gift ? 'cogs_giftcards' : 'cogs_goods';
  const cardAcct = o.cardId != null ? `card:${o.cardId}` : 'card_unassigned';
  const buyerAcct = o.buyerId != null ? `buyer:${o.buyerId}` : 'ar_unassigned';
  const day = orderDay(o);
  const pre = day < ctx.goLive; // carried by the opening entry
  const B = (!pre ? taxFillCents(o) : null) ?? cents((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0));
  const S = o.salePrice == null ? null : cents(o.salePrice);
  const id = o.id;
  const label = `${o.platform} order ${id}`;
  const shares = returnShares(o);
  const saleDate = st.sold ? ctx.events.get('sold') ?? null : null;
  const lostDate = st.lost ? ctx.events.get('lost') ?? null : null;
  // Where a credit that arrives on `date` goes: the order's state as of that date, never a past period.
  const creditAt = (date: string) => (saleDate && saleDate <= date ? cogs : lostDate && lostDate <= date ? 'inventory_loss' : inv);
  const refundedPosted = o.returns
    .filter(r => r.status === 'refunded')
    .filter(r => ctx.events.has(`refunded:${r.id}`) && ctx.events.get(`refunded:${r.id}`)! >= ctx.goLive);

  // Cashback as a series of immutable deltas between observations. Orders before go-live: the first
  // observation is the baseline the opening entry carried, later ones post.
  let obs = cashbackObs(ctx.events);
  if (obs.length === 0) { const t = cbTriple(o); obs = [{ seq: 0, date: pre ? dayBefore(ctx.goLive) : day, ...t }]; }
  const baseIdx = pre ? cashbackBaselineIdx(obs, ctx.goLive) : -1;
  const baseline = pre ? obs[baseIdx] : { cb: 0, pc: 0, ax: 0 };
  const baseC = baseline.cb + baseline.pc + baseline.ax;
  const deltas: { seq: number; date: string; cb: number; pc: number; ax: number }[] = [];
  for (let i = pre ? baseIdx + 1 : 0; i < obs.length; i++) {
    const prev = i === 0 ? { cb: 0, pc: 0, ax: 0 } : obs[i - 1];
    // Nothing posts before go-live: a change observed earlier is dated go-live at the earliest.
    deltas.push({ seq: obs[i].seq, date: obs[i].date < ctx.goLive ? ctx.goLive : obs[i].date, cb: obs[i].cb - prev.cb, pc: obs[i].pc - prev.pc, ax: obs[i].ax - prev.ax });
  }

  // 1. Purchase
  if (!pre && B !== 0) {
    out.push({
      sourceKey: `order:${id}:purchase`, date: day, memo: `Purchase, ${label}`, source: 'order',
      lines: [line(inv, B, id), line(cardAcct, -B, id)],
    });
  }

  // 2. Cashback deltas
  for (const dl of deltas) {
    const tot = dl.cb + dl.pc + dl.ax;
    if (dl.cb === 0 && dl.pc === 0 && dl.ax === 0) continue;
    const lines: LineInput[] = [];
    if (dl.cb) lines.push(line('cashback_card_recv', dl.cb, id));
    if (dl.pc) lines.push(line('cashback_portal_recv', dl.pc, id));
    if (dl.ax) lines.push(line('amex_offer_recv', dl.ax, id));
    lines.push(line(creditAt(dl.date), -tot, id));
    out.push({ sourceKey: `order:${id}:cashback:${dl.seq}`, date: dl.date, memo: `Cashback, ${label}`, source: 'order', lines });
  }

  // Inventory this order carries when the sale / loss happens: what it started with, less credits that
  // went to inventory (cashback and refunds dated before that point).
  const startInv = pre ? (ctx.openingInv ?? Math.max(B - baseC, 0)) : B;
  const invCredits = deltas.reduce((t, dl) => t + (creditAt(dl.date) === inv ? dl.cb + dl.pc + dl.ax : 0), 0)
    + refundedPosted.reduce((t, r) => t + (creditAt(ctx.events.get(`refunded:${r.id}`)!) === inv ? (shares.get(r.id) ?? 0) : 0), 0);
  const carried = startInv - invCredits;

  // 3. Sale
  if (st.sold && S != null && saleDate && saleDate >= ctx.goLive) {
    // Only the submitted cards were sold (S covers just those), so only their share of the
    // inventory moves to cost of goods; the unsent cards stay in inventory until submitted.
    const X = gift ? Math.round(carried * submittedShare(o.giftCards)) : carried;
    const lines = [line(buyerAcct, S, id), line('sales_resell', -S, id)];
    if (X !== 0) { lines.push(line(cogs, X, id), line(inv, -X, id)); }
    out.push({ sourceKey: `order:${id}:sale`, date: saleDate, memo: `Sale, ${label}`, source: 'order', lines });
  }

  // 3b. Cards sent after go-live on an order whose first cards sold before it: the opening carried the rest as stock.
  // shortcut: the payout is dated the day the cards were sent, stamp its own day if the gap ever matters.
  if (gift && pre && st.sold && S != null && saleDate && saleDate < ctx.goLive && ctx.openingInv != null) {
    const isLate = (c: GiftCardForBooks) => (dayOfDate(c.ccSubmittedAt) ?? '') >= ctx.goLive;
    const lateCards = o.giftCards.filter(isLate), all = submittedShare(o.giftCards), early = sentBefore(o.giftCards, ctx.goLive);
    if (lateCards.length > 0 && early < 1) {
      const date = lateCards.map(c => dayOfDate(c.ccSubmittedAt)!).sort()[0];
      const price = Math.round(S * (all - early) / all), X = Math.round(carried * (all - early) / (1 - early));
      out.push({ sourceKey: `order:${id}:sale:late`, date, memo: `Sale of the remaining cards, ${label}`, source: 'order',
        lines: [line(buyerAcct, price, id), line('sales_resell', -price, id), line(cogs, X, id), line(inv, -X, id)] });
      // First cards still unpaid at go-live: the payout below covers every card.
      if ((ctx.events.get('paid') ?? ctx.goLive) < ctx.goLive && giftPaymentReceived({ giftCards: lateCards }, ctx.now)) out.push({ sourceKey: `order:${id}:paid:late`, date, memo: `Payout of the remaining cards, ${label}`, source: 'order',
        lines: [line('undeposited_payouts', price, id), line(buyerAcct, -price, id)] });
    }
  }

  // 4. Paid
  const paidDate = ctx.events.get('paid');
  const claimC = o.bgClaimPaidAmount != null ? cents(o.bgClaimPaidAmount) : 0;
  const claimDay = o.bgClaimPaidAt?.slice(0, 10) ?? null;
  const P = S == null ? 0 : o.bgPaidAmount != null ? cents(o.bgPaidAmount) : S;
  if (st.paid && S != null && paidDate && paidDate >= ctx.goLive) {
    const lines = [line('undeposited_payouts', P, id), line(buyerAcct, -P, id)];
    if (st.finalPay && claimC === 0) { // with a claim, the claim entry settles what is left
      const d = S - P;
      if (d > 0) lines.push(line('returns_allowances', d, id, KNOWN_SHORTFALL), line(buyerAcct, -d, id));
      else if (d < 0) lines.push(line(buyerAcct, -d, id), line('other_income', d, id, KNOWN_SHORTFALL));
    }
    out.push({ sourceKey: `order:${id}:paid`, date: paidDate, memo: `Payout, ${label}`, source: 'order', lines });
  }

  // 4b. Claim payout, posted once on the day BG paid it (key order:N:claim); a re-run replaces, never adds. On a sold order the
  // claim pays the sale: it clears the buyer receivable, and as BG's final word whatever the payouts leave is a shortfall (or extra).
  // With no sale it is income (it offsets a lost order's inventory loss). Like a payout, one paid before go-live is not posted.
  if (claimC > 0 && claimDay && claimDay >= ctx.goLive) {
    const lines = [line('undeposited_payouts', claimC, id)];
    if (st.sold && S != null) {
      const d = S - (st.paid ? P : 0) - claimC;
      lines.push(line(buyerAcct, -claimC, id));
      if (d > 0) lines.push(line('returns_allowances', d, id, KNOWN_SHORTFALL), line(buyerAcct, -d, id));
      else if (d < 0) lines.push(line(buyerAcct, -d, id), line('other_income', d, id, KNOWN_SHORTFALL));
    } else lines.push(line('other_income', -claimC, id));
    out.push({ sourceKey: `order:${id}:claim`, date: claimDay, memo: `BuyingGroup claim payout, ${label}`, source: 'order', lines });
  }

  // 5. Returns refunded, at the stamped refund date; the credit follows the order's state as of that date
  for (const r of refundedPosted) {
    const date = ctx.events.get(`refunded:${r.id}`)!;
    const refund = cents(r.refundAmount);
    const share = shares.get(r.id) ?? 0;
    const lines = [line(cardAcct, refund, id), line(creditAt(date), -share, id)];
    const diff = share - refund; // balances the entry
    if (diff < 0) lines.push(line('other_income', diff, id, KNOWN_REFUND));
    else if (diff > 0) lines.push(line('exp_other', diff, id, KNOWN_REFUND));
    out.push({ sourceKey: `order:${id}:return:${r.id}`, date, memo: `Return refunded, ${label}`, source: 'order', lines });
  }

  // 6. Lost (no sale): what is left in inventory at the loss date
  if (st.lost && lostDate && lostDate >= ctx.goLive) {
    if (carried > 0) {
      out.push({
        sourceKey: `order:${id}:lost`, date: lostDate, memo: `Lost, ${label}`, source: 'order',
        lines: [line('inventory_loss', carried, id), line(inv, -carried, id)],
      });
    }
  }

  return out.filter(e => e.lines.some(l => l.amountCents !== 0));
}
