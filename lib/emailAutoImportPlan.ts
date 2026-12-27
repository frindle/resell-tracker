import { createHash } from 'node:crypto';
import { routeEmail, type EmailKind, type EmailRowInput, type RefundReason, type RouteRule } from './emailParse.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';
import { matchShippingRule, type AddressRule } from './shippingRuleMatch.ts';
import type { BgReceiptEmail } from './bgReceiptEmail.ts';
import type { BgExpiry } from './emailNoise.ts';
import type { BgPriceChange } from './bgPriceChange.ts';
import { emailOrderedAt } from './orderedAt.ts';
import { isUselessDescription } from './gapFill.ts';
import { resolveMerchant, type LearnedMerchant } from './merchants.ts';
import type { PayPalReceipt } from './paypalReceipt.ts';
import type { RemittanceParse } from './remittanceParse.ts';

// What the automatic inbox import does with each email, decided without
// touching the database or the inbox so it can be tested on its own.
//
// It imports exactly what a person would get by pressing Import on the
// Email tab with the default picks: ordered, shipped and delivered emails
// that carry an order number and belong to one user. Everything else stays
// in the inbox for a person to look at.

export type HoldReason =
  | 'unassigned'        // no user's Email Routing address matches
  | 'ambiguous'         // more than one user's address matches
  | 'needs-review'      // refund, other kind, or a cancel not applied: not acted on yet; later mail (resolveHeldCancel) or inbox triage settles it
  | 'action-needed'     // the store asked the owner a question (keep or cancel, do you still want it): the order is never changed
  | 'no-commitment'     // a BuyingGroup notice for a commitment the tracker doesn't have
  | 'partial-cancel'    // a cancellation that doesn't cover the whole order, and nothing was applied (no match yet, no link yet): read again next run
  | 'partial-cancel-already' // the same, and an earlier run already took this cancel off (its note is on the order): nothing left to do but the cost
  | 'partial-cancel-applied' // the same, and the cancelled line's units were already released: only the order's cost is left
  | 'locked-order'      // a cancellation for an order someone locked
  | 'new-store'         // a sender the tracker doesn't know yet (see lib/merchants.ts)
  | 'no-order-number'   // the parser found no order number
  | 'waiting-for-order' // shipping/delivery note whose order is not in the tracker yet
  | 'no-matching-order'; // still no order for it after WAIT_FOR_ORDER_MS

export type HeldEmail = { id: string; userId: number | null; platform: string; kind: EmailKind; reason: HoldReason; /** A refund email held: its class, for the [email-refund] log line. */ refund?: RefundReason };

export type UserBatch = { inputs: EmailRowInput[]; ids: string[]; noTotal: number };

/** A shipping or delivery email with no tracking number in it, for an order that is being imported. */
export type ShippedNoTracking = { id: string; userId: number; platform: string; order: string };

/** A shipping or delivery email for an order that is being imported: the merchant says it shipped. `date` is the email's. */
export type ShippedEmail = { userId: number; platform: string; order: string; date: string };

/** A cancellation email for an order the user has (or that this run imports). */
export type CancelEmail = { id: string; userId: number; platform: string; order: string; amount: number; whole: boolean; /** Item name(s) the email gives, to fill an order that has none. */ item?: string; /** The email's date, for the order note a partial cancel leaves. */ date?: string; /** Amazon could not deliver the package: the item never arrived. */ undeliverable?: boolean; /** A Walmart refund email read as a cancel: logged as [email-refund], and an order already cancelled is held, not released again. */ refund?: boolean; /** The email names only some of the order: it never cancels the whole order (lib/emailAutoImport.ts applyPartialCancel cuts the named item). */ partial?: boolean; /** Who cancelled, when the email plainly says. */ by?: 'store' | 'self' };

/** A store asking the owner to answer. `userId` is null when no user claims the email. `deadline` is '' when the email gives none. */
export type ActionNeededEmail = { id: string; userId: number | null; platform: string; order: string; deadline: string; /** CardCenter card problem: no order number, its own push text. */ cardIssue?: true; /** CardCenter's id of that card. */ ccCardId?: string };

/** A cancel email not applied and not settled by later mail: held, sent to inbox triage, and reported (counts and shapes only) so its wording can be read. */
export type UnconfirmedCancel = { id: string; platform: string; subject: string; snippet: string; date: string };

/** A Walmart refund email for a return the user's order has (or that this run creates). `date` is the email's, '' when undated. */
export type RefundEmail = { id: string; messageId: string; userId: number; platform: string; order: string; amount: number; date: string; item?: string };

/** An Amazon ORDER or SHIPPED email that was imported: the order it names and a safe link to its page, if the email had one. */
export type AmazonVisitHint = { userId: number; order: string; kind: 'ordered' | 'shipped'; link?: string };

/** A PayPal receipt to link to one of the user's orders (lib/paypalMatch.ts). `date` is the email's date. */
export type PaymentEmail = { id: string; userId: number; receipt: PayPalReceipt; date: string };

/** A delay notice for an order the user has (or that this run imports). `estimate` is '' when the email gives none. */
export type DelayEmail = { id: string; userId: number; platform: string; order: string; estimate: string; date: string };

/** An Amazon "Shipping address updated" email for an order the user has: the order's new ship-to. */
export type AddressUpdateEmail = { id: string; userId: number; platform: string; order: string; address: string };

/** The buyer for an order whose ship-to changed: the group the new address belongs to, even over a hand-set buyer (a
 * changed address almost always means a new group). No shipping rule for the new address: the buyer stays. */
export function addressUpdateBuyer(order: { buyerId: number | null }, address: string, rules: readonly AddressRule[]): number | null {
  return matchShippingRule(address, rules)?.buyerId ?? order.buyerId;
}

/** An order / shipping / delay email that gave the merchant's expected delivery (YYYY-MM-DD days). `date` is the email's. */
export type ExpectedEmail = { userId: number; order: string; start: string; end: string; date: string };

/** A BuyingGroup deal-expired notice for a user's commitment. */
export type BgExpiryEmail = { id: string; userId: number } & BgExpiry;

/** A BuyingGroup "Commitment Price Change Scheduled" notice for a user's commitment. `date` is the email's. */
export type BgPriceChangeEmail = { id: string; userId: number; date: string } & BgPriceChange;

/** A group payment email with its parsed remittance. */
export type RemittanceEmail = { id: string; remittance: RemittanceParse };

/** A message positively known not to be an order. `purge` skips the 7-day archive. */
export type NoiseEmail = { id: string; purge: boolean };

/**
 * What later evidence says about a cancel email that was not applied (see resolveHeldCancel):
 *   superseded: a clear cancel for the order came later (or the order is already cancelled): the email adds nothing;
 *   dismiss:    the order shipped or was delivered after the email: it was not cancelled;
 *   apply:      a refund for the order's full total: the cancel is applied (it is in plan.cancels);
 *   open:       nothing settles it yet: held, and inbox triage reads it.
 */
export type HeldCancelOutcome = 'superseded' | 'dismiss' | 'apply' | 'open';
/** A held cancel email that later evidence settled. superseded and dismiss are removed from the inbox; apply goes through plan.cancels. */
export type ResolvedCancel = { id: string; userId: number; platform: string; order: string; outcome: Exclude<HeldCancelOutcome, 'open'> };
/** What the database knows about one order (lib/emailAutoImport.ts). Times are epoch ms, the latest across the order's tracking numbers. */
export type OrderEvidence = { cost: number; cancelled: boolean; deliveredAt: number | null; shippedAt: number | null };
/** Another email in the same batch about the same user's order, reduced to what resolveHeldCancel reads. `date` is null when undated. */
export type OrderEvent = {
  kind: EmailKind;
  date: number | null;
  /** A cancel the plan applies by itself (a store's own stated cancel, or a Walmart "cancelled" refund), with what it covers. */
  stated?: { whole: boolean; amount: number };
  /** A Walmart refund with no stated reason: its amount. */
  refund?: number;
};
/** The held cancel email: its date (null when undated), and whether it names only some items or doubts the cancel itself. */
export type HeldCancelInfo = { date: number | null; partial: boolean; doubt: boolean };

/** One box holding several orders: the email's item count is for all of them together. */
export type CombinedBox = { userId: number; orders: string[]; units: number };

/** The warning for a combined box whose item count is not what its orders add up to; null when it agrees. */
export function combinedBoxProblem(units: number, orders: readonly { id: number; units: number }[]): string | null {
  const total = orders.reduce((n, o) => n + o.units, 0);
  if (total === units) return null;
  return `Amazon shipped ${units} items in one box for orders ${orders.map(o => `#${o.id} (${o.units})`).join(' and ')}, which add up to ${total}. `
    + (units < total ? 'Unless the rest ships separately, check' : 'Check') + " each order's quantity.";
}

export type AutoImportPlan = {
  combined: CombinedBox[];
  users: Map<number, UserBatch>; held: HeldEmail[]; shippedNoTracking: ShippedNoTracking[]; shipped: ShippedEmail[]; cancels: CancelEmail[];
  /** Walmart refund emails about a return: recorded on the order's returns (lib/emailAutoImport.ts applyRefunds). */
  refunds: RefundEmail[];
  /** Walmart refund emails with no stated reason, held: the order's page is read to see whether it was cancelled (lib/walmartRefundCheck.ts). */
  refundChecks: { id: string; userId: number; order: string }[];
  /** Walmart refund emails with no stated reason whose order the page read has since marked cancelled: applied, removed from the inbox. */
  refundDone: string[];
  /** Amazon order and shipping emails, for the targeted visit queue (lib/amazonVisitQueue.ts). */
  amazonVisits: AmazonVisitHint[];
  /** BuyingGroup receipt emails: they trigger the receipt sync, they are never imported. */
  receipts: BgReceiptEmail[];
  delays: DelayEmail[];
  addressUpdates: AddressUpdateEmail[];
  /** Expected delivery days the emails gave, written after the import (lib/expectedDeliveryDb.ts). */
  expected: ExpectedEmail[];
  expiries: BgExpiryEmail[];
  priceChanges: BgPriceChangeEmail[];
  /** Not orders (promos, sign-in alerts, surveys, notices): deleted from the inbox. */
  noise: NoiseEmail[];
  /** Stores asking the owner a question: pushed once each, held, never applied to an order. */
  actionNeeded: ActionNeededEmail[];
  /** Cancel emails not applied and not settled by later mail (held as needs-review, and inbox triage candidates). */
  unconfirmedCancels: UnconfirmedCancel[];
  /** Held cancel emails that later evidence settled (resolveHeldCancel). */
  resolvedCancels: ResolvedCancel[];
  /** A buying group's payment emails: recorded as group payments, never imported, left in the inbox (so they can be re-read). */
  remittances: RemittanceEmail[];
  /** PayPal receipts: linked to an order afterwards (paypalMatch), never imported. */
  payments: PaymentEmail[];
};

export type PlanContext = {
  rules: readonly RouteRule[];
  onlyUserId: number | null;
  /** Normalized (digits only) order numbers each user already has. */
  knownOrders: (userId: number) => ReadonlySet<string>;
  /** Normalized order numbers each user has cancelled. Absent: none. */
  cancelledOrders?: (userId: number) => ReadonlySet<string>;
  /** Shipping-address rules for a user, to pre-fill the buyer like the Email tab does. */
  shippingRules: (userId: number) => readonly { pattern: string; buyerId: number }[];
  /** Stores a person confirmed on the Email tab. */
  learnedMerchants?: readonly LearnedMerchant[];
  /** The users holding a BuyingGroup commitment id, for notices that no routing rule claims. */
  commitmentOwners?: (commitmentId: string) => readonly number[];
  /** What the database knows about a user's order (digits only), for held cancel emails. Undefined when it has none, or several share the number. */
  orderEvidence?: (userId: number, order: string) => OrderEvidence | undefined;
  /** A user's live Walmart order (digits only): its total (tax and shipping included) and whether a return is on file. Undefined when it has none, or several share the number. */
  refundFacts?: (userId: number, order: string) => { cost: number; hasReturn: boolean } | undefined;
  now: number;
};

/** The one user holding the commitment a BuyingGroup notice names; null when none or several do. */
function bgNoticeOwner(email: ParsedEmailOrder, ctx: PlanContext): number | null {
  const ids = email.bgPriceChange ? [email.bgPriceChange.commitmentId]
    : email.bgExpiry ? [email.bgExpiry.expiredId, email.bgExpiry.originalId]
    : email.bgUploadDeadline ? [email.bgUploadDeadline.commitmentId] : [];
  const owners = new Set(ids.flatMap(c => (c && ctx.commitmentOwners ? ctx.commitmentOwners(c) : [])));
  return owners.size === 1 ? [...owners][0] : null;
}

const IMPORT_KINDS: ReadonlySet<EmailKind> = new Set(['ordered', 'shipped', 'delivered', 'cancelled']);

/** A shipping note that arrives before its order email waits this long before it is flagged. */
export const WAIT_FOR_ORDER_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Order numbers whose every order is cancelled, per user. A number shared by a cancelled order and a live one is left out:
 * a no-reason refund for it may belong to the live order, so it is not counted as that cancel's money back.
 */
export function cancelledOnlyNumbers(orders: readonly { userId: number | null; orderNumber: string | null; cancelled: boolean }[]): Map<number, Set<string>> {
  const live = new Set<string>();
  for (const o of orders) { const d = digitsOf(o.orderNumber); if (o.userId != null && d && !o.cancelled) live.add(`${o.userId}:${d}`); }
  const out = new Map<number, Set<string>>();
  for (const o of orders) {
    const d = digitsOf(o.orderNumber);
    if (o.userId == null || !d || !o.cancelled || live.has(`${o.userId}:${d}`)) continue;
    out.set(o.userId, (out.get(o.userId) ?? new Set<string>()).add(d));
  }
  return out;
}

export const digitsOf = (s: string | null | undefined) => String(s ?? '').replace(/\D/g, '');

/**
 * What later evidence says about a cancel email that was not applied (the email is `held`; `events` are the batch's other emails
 * about the same user's order; `evidence` is the database's). Checked in this order:
 *   1. superseded: a clear cancel of the whole order dated after it (the plan applies that one by itself). When the held email
 *      does not doubt the cancel, any clear cancel, or the order already cancelled, says the same thing.
 *   2. dismiss: the order shipped or was delivered after the email's date, so it was not cancelled. Never for an email about
 *      only some items: the rest ships anyway.
 *   3. apply: a refund of the order's full total (a Walmart refund with no stated reason) dated after the email, for a dated
 *      email that names the whole order and does not doubt the cancel, about an order that nothing says shipped or was
 *      delivered (the database has no ship or delivery date, and no shipped or delivered email is in the batch).
 *   4. open: nothing settles it yet.
 * An undated email (or event) is never "after" anything. Pure: no database, no inbox.
 */
export function resolveHeldCancel(held: HeldCancelInfo, events: readonly OrderEvent[], evidence: OrderEvidence | undefined): HeldCancelOutcome {
  const after = (t: number | null | undefined): boolean => t != null && Number.isFinite(t) && held.date != null && t > held.date;
  const covers = (c: { whole: boolean; amount: number }): boolean => c.whole || (!!evidence && evidence.cost > 0 && c.amount >= evidence.cost - 1);
  if (events.some(e => e.stated && covers(e.stated) && (after(e.date) || !held.doubt))) return 'superseded';
  if (evidence?.cancelled && !held.doubt) return 'superseded';
  const moved = after(evidence?.shippedAt) || after(evidence?.deliveredAt) || events.some(e => (e.kind === 'shipped' || e.kind === 'delivered') && after(e.date));
  if (!held.partial && moved) return 'dismiss';
  // Applied only for an order that had not shipped or been delivered by the email's date (nothing at all says it moved), on a
  // refund dated after the email: a refund from before it, or after a delivery, may be for something else (a return).
  const unmoved = evidence != null && evidence.shippedAt == null && evidence.deliveredAt == null
    && !events.some(e => e.kind === 'shipped' || e.kind === 'delivered');
  if (!held.partial && !held.doubt && held.date != null && evidence && unmoved && !evidence.cancelled && evidence.cost > 0) {
    const refund = Math.max(0, ...events.filter(e => e.refund != null && after(e.date)).map(e => e.refund ?? 0));
    if (refund >= evidence.cost - 1) return 'apply';
  }
  return 'open';
}

/** The batch's facts about each order an email names, for resolveHeldCancel. */
function orderEvents(email: ParsedEmailOrder): [string, OrderEvent][] {
  const num = digitsOf(email.orderNumber);
  if (!num) return [];
  const t = email.undated ? NaN : Date.parse(email.date);
  const date = Number.isFinite(t) ? t : null;
  if (email.kind === 'shipped' || email.kind === 'delivered') {
    const nums = [...new Set([num, ...(email.extraOrders ?? []).map(x => digitsOf(x.orderNumber))].filter(Boolean))];
    return nums.map(n => [n, { kind: email.kind, date }]);
  }
  const c = email.cancel;
  if (email.kind === 'cancelled' && c && c.confirmed !== false && !c.partial) return [[num, { kind: email.kind, date, stated: { whole: c.whole, amount: c.amount } }]];
  const r = email.refund;
  if (email.kind === 'refund' && email.platform === 'Walmart' && r) {
    if (r.reason === 'not_delivered_or_cancelled') return [[num, { kind: email.kind, date, stated: { whole: r.whole, amount: r.amount } }]];
    if (r.reason === 'unknown' && r.amount > 0) return [[num, { kind: email.kind, date, refund: r.amount }]];
  }
  return [];
}

/** Reasons worth telling a person about. A short wait for the order email is not one. */
export function needsAttention(reason: HoldReason): boolean {
  return reason !== 'waiting-for-order';
}

export function planAutoImport(emails: readonly ParsedEmailOrder[], ctx: PlanContext): AutoImportPlan {
  const users = new Map<number, UserBatch>();
  const held: HeldEmail[] = [];
  const shippedNoTracking: ShippedNoTracking[] = [];
  const shipped: ShippedEmail[] = [];
  const combined: CombinedBox[] = [];
  const cancels: CancelEmail[] = [];
  const actionNeeded: ActionNeededEmail[] = [];
  const unconfirmedCancels: UnconfirmedCancel[] = [];
  const refunds: RefundEmail[] = [];
  const refundChecks: { id: string; userId: number; order: string }[] = [];
  const refundDone: string[] = [];
  const noReasonRefunds: { id: string; owner: number; order: string; amount: number; date?: string; item?: string }[] = [];
  const amazonVisits: AmazonVisitHint[] = [];
  const receipts: BgReceiptEmail[] = [];
  const payments: PaymentEmail[] = [];
  const remittances: RemittanceEmail[] = [];
  const delays: DelayEmail[] = [];
  const addressUpdates: AddressUpdateEmail[] = [];
  const expected: ExpectedEmail[] = [];
  const expiries: BgExpiryEmail[] = [];
  const priceChanges: BgPriceChangeEmail[] = [];
  const noise: NoiseEmail[] = [];
  const resolvedCancels: ResolvedCancel[] = [];
  const candidates: { email: ParsedEmailOrder; userId: number; platform: string }[] = [];
  // Cancel emails not applied, settled after the loop from the batch's other emails about the same order (events).
  const heldCancels: { id: string; owner: number; email: ParsedEmailOrder }[] = [];
  const events = new Map<string, { id: string; event: OrderEvent }[]>();

  for (const email of emails) {
    const id = String(email.uid);
    if (email.bgReceipt) {
      receipts.push({ id, receiptId: email.bgReceipt.receiptId, trackingNumbers: email.bgReceipt.trackingNumbers });
      continue;
    }
    if (email.remittance) {
      remittances.push({ id, remittance: email.remittance });
      continue;
    }
    // Known not-an-order mail needs no user: it is deleted whoever it was for.
    if (email.noise) {
      noise.push({ id, purge: email.noise.purge });
      continue;
    }
    // A Costco eGift delivery email belongs to lib/egiftIngest (link + card scrape), not to the order
    // import: never held (no "needs review" push) and never read as an order update.
    if (email.egiftDelivery) continue;
    // A Walmart return-label email only fills a return row's tracking (lib/walmartReturnLabelDb.ts); it is
    // not an order update and is never held.
    if (email.returnLabel) continue;
    // An Amazon Gift Card Reward email is only a credit on its order (lib/amazonRewardDb.ts): never an order, never held.
    if (email.amazonReward) continue;
    // CashStar Best Buy eGift mail is read by lib/cashstarGiftIngestDb (order, link, card): never imported by this plan, never held.
    if (email.cashstarGift) continue;
    const r = routeEmail(ctx.rules, email, { onlyUserId: ctx.onlyUserId });
    // A BuyingGroup notice names its commitment, so the commitment's owner is
    // the user whatever address BuyingGroup sent it to.
    const owner = r.userId ?? bgNoticeOwner(email, ctx);
    // A store asking the owner a question changes nothing on the order. It is pushed at high priority only when it names
    // one of that user's own orders: account, cart and phishing mail ("Action required: ...") has none, and keeps the
    // plain held alert (never a priority push to everyone).
    const askedOrder = digitsOf(email.orderNumber);
    const askedKnown = owner != null && !!askedOrder && ctx.knownOrders(owner).has(askedOrder);
    // CardCenter's card problem has no order: pushed once to its owner; an unassigned one stays held (and is pushed once a rule claims it).
    if (email.cardIssue) {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: owner == null ? (r.via === 'ambiguous' ? 'ambiguous' : 'unassigned') : 'action-needed' });
      if (owner != null) actionNeeded.push({ id, userId: owner, platform: email.platform, order: '', deadline: '', cardIssue: true, ...(email.ccCardId ? { ccCardId: email.ccCardId } : {}) });
      continue;
    }
    if (email.kind === 'action-needed') {
      if (askedKnown) {
        held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'action-needed' });
        actionNeeded.push({ id, userId: owner, platform: email.platform, order: askedOrder, deadline: email.action?.deadline ?? '' });
      } else {
        held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: owner == null ? (r.via === 'ambiguous' ? 'ambiguous' : 'unassigned') : 'needs-review' });
      }
      continue;
    }
    if (owner == null) {
      held.push({ id, userId: null, platform: email.platform, kind: email.kind, reason: r.via === 'ambiguous' ? 'ambiguous' : 'unassigned' });
      continue;
    }
    for (const [order, event] of orderEvents(email)) events.set(`${owner}:${order}`, [...(events.get(`${owner}:${order}`) ?? []), { id, event }]);
    if (email.bgExpiry) {
      expiries.push({ id, userId: owner, ...email.bgExpiry });
      continue;
    }
    // A deadline reminder changes nothing: one plain held alert (needs-review), so triage stops escalating it.
    if (email.bgUploadDeadline || email.bfmrNotice || email.retailNotice) {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'needs-review' });
      continue;
    }
    if (email.bgPriceChange) {
      priceChanges.push({ id, userId: owner, date: email.date, ...email.bgPriceChange });
      continue;
    }
    // A PayPal receipt is not an order: it is linked to one afterwards (paypalMatch).
    if (email.kind === 'payment' && email.payment) {
      payments.push({ id, userId: owner, receipt: email.payment, date: email.date });
      continue;
    }
    // A Walmart refund is acted on when its class and order are clear; otherwise it is held for a person (and triage).
    if (email.kind === 'refund' && email.platform === 'Walmart' && email.refund) {
      const num = digitsOf(email.orderNumber);
      const r = email.refund;
      if (r.reason === 'unknown' && num && ctx.knownOrders(owner).has(num)) {
        // The order's own page decides. Once it reads cancelled this refund is that cancel's money back: applied.
        if (ctx.cancelledOrders?.(owner)?.has(num)) refundDone.push(id);
        else {
          held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'needs-review', refund: r.reason });
          refundChecks.push({ id, userId: owner, order: num });
          if (r.amount > 0) noReasonRefunds.push({ id, owner, order: num, amount: r.amount, ...(email.undated ? {} : { date: email.date }), ...(email.itemDescription ? { item: email.itemDescription } : {}) });
        }
      } else if (r.reason === 'unknown' || !num || !ctx.knownOrders(owner).has(num)) {
        held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'needs-review', refund: r.reason });
      } else if (r.reason === 'not_delivered_or_cancelled') {
        cancels.push({ id, userId: owner, platform: email.platform, order: num, amount: r.amount, whole: r.whole, item: email.itemDescription, ...(email.undated ? {} : { date: email.date }), refund: true });
      } else {
        refunds.push({ id, messageId: email.messageId, userId: owner, platform: email.platform, order: num, amount: r.amount, date: email.undated ? '' : email.date, ...(email.itemDescription ? { item: email.itemDescription } : {}) });
      }
      continue;
    }
    // A cancel email not applied (not the store's own stated cancel, a reply or forward, or a doubt or date in it): never a
    // cancel by itself. Later mail about the order settles it below.
    if (email.kind === 'cancelled' && email.cancel?.confirmed === false) {
      heldCancels.push({ id, owner, email });
      continue;
    }
    if (!IMPORT_KINDS.has(email.kind) && email.kind !== 'delayed' && email.kind !== 'address-updated') {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'needs-review' });
      continue;
    }
    const merchant = resolveMerchant(email.platform, email.from, ctx.learnedMerchants ?? []);
    if (!merchant.known) {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'new-store' });
      continue;
    }
    if (!digitsOf(email.orderNumber)) {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'no-order-number' });
      continue;
    }
    candidates.push({ email, userId: owner, platform: merchant.platform });
  }

  // Held no-reason refunds that add up to the order's full total (cents, so within 1 cent) on an order with no return: Walmart
  // refunded the whole order, which is a cancel. Applied like a Walmart cancel email (applyCancels) through the first email;
  // the others are read as that cancel's money back on the next run (refundDone). Held emails stay in the inbox, so an order
  // whose refunds were held before this rule existed is decided again by the next run.
  const refundGroups = new Map<string, typeof noReasonRefunds>();
  for (const n of noReasonRefunds) refundGroups.set(`${n.owner}:${n.order}`, [...(refundGroups.get(`${n.owner}:${n.order}`) ?? []), n]);
  for (const group of refundGroups.values()) {
    const f = ctx.refundFacts?.(group[0].owner, group[0].order);
    const cents = (x: number) => Math.round(x * 100);
    const total = cents(group.reduce((a, g) => a + g.amount, 0));
    if (!f || f.hasReturn || f.cost <= 0 || total < cents(f.cost) - 1) continue;
    const [first] = group;
    const at = held.findIndex(h => h.id === first.id);
    if (at >= 0) held.splice(at, 1);
    const check = refundChecks.findIndex(c => c.id === first.id);
    if (check >= 0) refundChecks.splice(check, 1);
    cancels.push({ id: first.id, userId: first.owner, platform: 'Walmart', order: first.order, amount: total / 100, whole: true, ...(first.item ? { item: first.item } : {}), ...(first.date ? { date: first.date } : {}), refund: true });
  }

  for (const { id, owner, email } of heldCancels) {
    const num = digitsOf(email.orderNumber);
    const t = email.undated ? NaN : Date.parse(email.date);
    const others = (events.get(`${owner}:${num}`) ?? []).filter(e => e.id !== id).map(e => e.event);
    const outcome = num
      ? resolveHeldCancel({ date: Number.isFinite(t) ? t : null, partial: !!email.cancel?.partial, doubt: !!email.cancel?.doubt }, others, ctx.orderEvidence?.(owner, num))
      : 'open';
    if (outcome === 'open') {
      held.push({ id, userId: owner, platform: email.platform, kind: email.kind, reason: 'needs-review' });
      unconfirmedCancels.push({ id, platform: email.platform, subject: email.subject, snippet: email.rawSnippet, date: email.date });
      continue;
    }
    resolvedCancels.push({ id, userId: owner, platform: email.platform, order: num, outcome });
    if (outcome === 'apply') {
      // The refund that settled it: dated after the held email (resolveHeldCancel).
      const amount = Math.max(0, ...others.filter(e => e.refund != null && e.date != null && e.date > t).map(e => e.refund ?? 0));
      cancels.push({ id, userId: owner, platform: email.platform, order: num, amount, whole: true, item: email.itemDescription, ...(email.undated ? {} : { date: email.date }) });
    }
  }

  // A shipping or delivery note only fills in an order that exists, so one
  // that arrives before its order email (or without one) would be thrown
  // away by the import. Keep it until the order shows up.
  const orderedInBatch = new Set(candidates.filter(c => c.email.kind === 'ordered').map(c => `${c.userId}:${digitsOf(c.email.orderNumber)}`));

  for (const { email, userId, platform } of candidates) {
    const id = String(email.uid);
    const num = digitsOf(email.orderNumber);
    // An email covering several orders waits until every one of them exists.
    const parts = [{ order: num }, ...(email.kind === 'cancelled' ? [] : email.extraOrders ?? []).map(x => ({ order: digitsOf(x.orderNumber) }))];
    const unknown = (n: string) => !orderedInBatch.has(`${userId}:${n}`) && !ctx.knownOrders(userId).has(n);
    if (email.kind !== 'ordered' && parts.some(x => x.order && unknown(x.order))) {
      const age = ctx.now - new Date(email.date).getTime();
      // An undated email can't be timed (its date is when the cache read it, which restarts), so it's flagged straight away.
      const reason: HoldReason = email.undated || !Number.isFinite(age) || age > WAIT_FOR_ORDER_MS ? 'no-matching-order' : 'waiting-for-order';
      held.push({ id, userId, platform: email.platform, kind: email.kind, reason });
      continue;
    }
    if (email.expected && !email.undated) expected.push({ userId, order: email.orderNumber.trim(), start: email.expected.start, end: email.expected.end, date: email.date });
    if (email.kind === 'address-updated') {
      // Only Amazon's own email, with an address in it; anything else is for a person.
      if (platform !== 'Amazon' || !email.shippingAddress) held.push({ id, userId, platform: email.platform, kind: email.kind, reason: 'needs-review' });
      else addressUpdates.push({ id, userId, platform, order: num, address: email.shippingAddress });
      continue;
    }
    if (email.kind === 'delayed') {
      delays.push({ id, userId, platform, order: num, estimate: email.delay?.estimate ?? '', date: email.date });
      continue;
    }
    if (email.kind === 'cancelled') {
      cancels.push({ id, userId, platform, order: num, amount: email.cancel?.amount ?? 0, whole: email.cancel?.whole ?? false, item: email.itemDescription, ...(email.undated ? {} : { date: email.date }), ...(email.cancel?.undeliverable ? { undeliverable: true } : {}), ...(email.cancel?.partial ? { partial: true } : {}), ...(email.cancel?.by ? { by: email.cancel.by } : {}) });
      continue;
    }
    const buyer = matchShippingRule(email.shippingAddress, ctx.shippingRules(userId));
    const batch = users.get(userId) ?? { inputs: [], ids: [], noTotal: 0 };
    batch.inputs.push({
      kind: email.kind,
      platform,
      orderNumber: email.orderNumber.trim(),
      orderDate: email.date,
      ...(emailOrderedAt(email) ? { orderedAt: emailOrderedAt(email)! } : {}),
      itemDescription: email.itemDescription,
      cost: email.cost,
      shippingCost: 0,
      salePrice: null,
      buyerId: buyer ? String(buyer.buyerId) : '',
      cardId: '',
      cashbackAmount: 0,
      shippingAddress: email.shippingAddress || '',
      trackingNumbers: email.trackingNumbers,
      ...(email.merchandiseSubtotal != null ? { merchandiseSubtotal: email.merchandiseSubtotal } : {}),
      ...(email.paymentLast4 ? { paymentLast4: email.paymentLast4 } : {}),
    });
    batch.ids.push(id);
    if (platform === 'Amazon' && (email.kind === 'ordered' || email.kind === 'shipped')) {
      amazonVisits.push({ userId, order: email.orderNumber.trim(), kind: email.kind, ...(email.orderLink ? { link: email.orderLink } : {}) });
      for (const x of email.extraOrders ?? []) if (digitsOf(x.orderNumber) && digitsOf(x.orderNumber) !== num) amazonVisits.push({ userId, order: x.orderNumber.trim(), kind: email.kind });
    }
    if (email.kind === 'ordered' && !(email.cost > 0)) batch.noTotal++;
    if (email.kind !== 'ordered' && email.trackingNumbers.length === 0) shippedNoTracking.push({ id, userId, platform, order: num });
    // Only a shipping or delivery email says the merchant shipped (an order confirmation or a delay notice does not).
    if (email.kind !== 'ordered' && !email.undated) shipped.push({ userId, platform, order: email.orderNumber.trim(), date: email.date });
    if (email.boxUnits && email.kind === 'shipped') combined.push({ userId, orders: [email.orderNumber, ...(email.extraOrders ?? []).map(x => x.orderNumber)].map(digitsOf), units: email.boxUnits });
    // The other orders in the same email get their own items and tracking.
    for (const x of email.extraOrders ?? []) {
      const n = digitsOf(x.orderNumber);
      if (!n || n === num) continue;
      batch.inputs.push({
        kind: email.kind, platform, orderNumber: x.orderNumber.trim(), orderDate: email.date,
        itemDescription: x.itemDescription, cost: 0, shippingCost: 0, salePrice: null,
        buyerId: buyer ? String(buyer.buyerId) : '', cardId: '', cashbackAmount: 0,
        shippingAddress: email.shippingAddress || '', trackingNumbers: x.trackingNumbers,
      });
      if (x.trackingNumbers.length === 0) shippedNoTracking.push({ id, userId, platform, order: n });
      if (email.kind !== 'ordered' && !email.undated) shipped.push({ userId, platform, order: x.orderNumber.trim(), date: email.date });
    }
    users.set(userId, batch);
  }

  return { users, held, shippedNoTracking, shipped, combined, cancels, actionNeeded, unconfirmedCancels, resolvedCancels, refunds, refundChecks, refundDone, amazonVisits, receipts, delays, addressUpdates, expected, expiries, priceChanges, noise, payments, remittances };
}

export type CancelTarget = { id: number; cost: number; cancelled: boolean; locked: boolean };
export type CancelAction = 'cancel' | 'already-cancelled' | 'partial-cancel' | 'locked-order' | 'no-matching-order';

/**
 * What a cancellation email does to its order. The whole order is cancelled
 * when the email says so, or when the amount it released covers the order's
 * total (Walmart says "Some items were canceled" even when that is all of
 * them). An email that names only some items (`partial`) never cancels the
 * whole order: it is a partial cancel of the named item (applyPartialCancel).
 */
export function cancelAction(c: Pick<CancelEmail, 'amount' | 'whole' | 'partial'>, o: CancelTarget | undefined): CancelAction {
  if (!o) return 'no-matching-order';
  if (o.cancelled) return 'already-cancelled';
  const covers = !c.partial && (c.whole || (c.amount > 0 && o.cost > 0 && c.amount >= o.cost - 1));
  if (!covers) return 'partial-cancel';
  return o.locked ? 'locked-order' : 'cancel';
}

/**
 * Whether a cancel email's item name fills the order's description: for a
 * cancel this run acts on or an order already cancelled, never on a live
 * locked order, and never over a real description.
 */
export function cancelFillsItem(
  action: CancelAction,
  o: { locked: boolean; itemDescription: string | null } | undefined,
  item: string | undefined,
): boolean {
  if (!o || !item || !isUselessDescription(o.itemDescription)) return false;
  // cancelOrder locks the order it cancels, so a cancelled order is filled
  // whatever its lock says; a live order must be unlocked.
  return action === 'already-cancelled' || (action === 'cancel' && !o.locked);
}

/**
 * Whether a cancel email's amount is written as "Cancelled order total" on an
 * order that was already cancelled: only when the cancel covers the whole
 * order. A partial amount is not the order's total. A cancelled order's cost
 * is zeroed, so with no cost to compare only an email that says "whole" counts.
 */
export function cancelWritesTotal(c: Pick<CancelEmail, 'amount' | 'whole'>, o: { cost: number }): boolean {
  return c.amount > 0 && (c.whole || (o.cost > 0 && c.amount >= o.cost - 1));
}

/**
 * What a delay notice does: 'note' writes the dated note, 'skip' leaves a
 * cancelled or locked order alone (the email is still handled), and 'no-order'
 * means the order was not found, so the email stays in the inbox.
 */
export function delayAction(o: { cancelled: boolean | null; locked: boolean | null } | undefined): 'note' | 'skip' | 'no-order' {
  if (!o) return 'no-order';
  return o.cancelled || o.locked ? 'skip' : 'note';
}

export type CancelNote = {
  platform: string;
  orderId: number;
  wasCost: number | null;
  released: readonly { group: string; name: string; quantity: number }[];
  /** BFMR reservations cancelled on BFMR, and why any others were left open. */
  bfmr?: { cancelled: number; left: readonly string[] };
  /** A partial cancel: the units cut from one line. The order's cost is left for a person. */
  partial?: { units: number; item: string };
  /** What the cancel did (or would do, with the setting off) on BuyingGroup and BFMR, one line each. */
  groupLines?: readonly string[];
  /** The package could not be delivered (the item never arrived). */
  undeliverable?: boolean;
};

function bfmrSuffix(n: CancelNote): string {
  if (!n.bfmr) return ' (still open on BFMR: reorder or cancel it there)';
  if (!n.bfmr.left.length) return ' (cancelled on BFMR too)';
  const why = [...new Set(n.bfmr.left)].join('; ');
  return n.bfmr.cancelled
    ? ` (${n.bfmr.cancelled} cancelled on BFMR, ${n.bfmr.left.length} left open: ${why})`
    : ` (left open on BFMR: ${why}. Cancel it there)`;
}

/** Pushover text for orders cancelled from their email. Tracker ids, not retailer order numbers. */
export function cancelNoteText(notes: readonly CancelNote[]): string {
  const lines: string[] = [];
  for (const n of notes) {
    const head = n.partial
      ? `${n.platform} partial cancel${n.undeliverable ? ' (undeliverable)' : ''} on order #${n.orderId}: ${n.partial.units}× ${n.partial.item.length > 60 ? `${n.partial.item.slice(0, 57)}…` : n.partial.item} released. The order's cost is unchanged: fix it.`
      : n.wasCost != null
      ? `${n.platform} ${n.undeliverable ? 'package undeliverable, cancelled' : 'cancelled'} order #${n.orderId} (was $${n.wasCost.toFixed(2)}): marked cancelled.`
      : `Order #${n.orderId} was already cancelled: released what it still held.`;
    lines.push(head);
    for (const r of n.released) {
      lines.push(`  Released ${r.group}: ${r.quantity}× ${r.name.length > 60 ? `${r.name.slice(0, 57)}…` : r.name}${r.group === 'BFMR' && !n.partial ? bfmrSuffix(n) : ''}`);
    }
    for (const g of n.groupLines ?? []) lines.push(`  ${g}`);
  }
  return lines.join('\n');
}

/**
 * Hold reasons that mean this code already acted on the cancel email (cut the links, or found its own note already on the order).
 * A plain 'partial-cancel' hold applied nothing (locked order, no link yet), so the email is read again until it does.
 */
export const ACTED_HOLD_REASONS: ReadonlySet<HoldReason> = new Set<HoldReason>(['partial-cancel-applied', 'partial-cancel-already']);

/**
 * Splits cancel emails into those to apply and those this code already acted on in an earlier run (and left held for a
 * person): the second kind must do nothing and log nothing, however many times the inbox is read again.
 */
export function splitActed<T extends { id: string }>(cancels: readonly T[], acted: ReadonlySet<string>): { fresh: T[]; repeats: T[] } {
  return { fresh: cancels.filter(c => !acted.has(c.id)), repeats: cancels.filter(c => acted.has(c.id)) };
}

/**
 * Pushover text for a store asking the owner to answer. The tracker's order id and item only when the order was found;
 * the deadline only when the email gives one. Never a retailer order number or an amount.
 */
export function actionNeededText(a: Pick<ActionNeededEmail, 'platform' | 'deadline' | 'cardIssue'>, order?: { id: number; item?: string | null }): string {
  if (a.cardIssue) return 'CardCenter reported a problem with a card and may hold its payment. Open the email and answer it.';
  const store = a.platform && a.platform !== 'Unknown' ? a.platform : 'A store';
  const item = order?.item ? String(order.item).trim() : '';
  const what = order ? ` about order #${order.id}${item ? ` (${item.length > 60 ? `${item.slice(0, 57)}…` : item})` : ''}` : '';
  return `${store} needs an answer${what}.${a.deadline ? ` Deadline: ${a.deadline}.` : ''} Answer the store. The tracker did not change the order.`;
}

/** What sendActionNeededAlerts reads and writes (lib/emailAutoImport.ts passes the settings store, the orders and Pushover). */
export type ActionAlertDeps = {
  /** Email ids (and ask keys) already alerted. */
  alerted: () => Promise<string[]>;
  save: (ids: string[]) => Promise<void>;
  findOrder: (userId: number, order: string) => Promise<{ id: number; item: string | null } | undefined>;
  /** Sends one push: false when it could not be sent (no Pushover keys), and throws when the push fails. */
  push: (userId: number, a: ActionNeededEmail, text: string) => Promise<boolean | void>;
  log?: (line: string) => void;
};

/**
 * A store asked the owner a question: one push per email, never repeated (deduped by email id with the held alerts, and by
 * user + order + deadline so a forward or a "Re:" quoting the same ask is not a second one). Each id is recorded only once its
 * push really went out, and as soon as it did, so a failure later in the loop cannot repeat the earlier pushes on every run. A
 * push that fails, or could not be sent, is tried again next run; the other asks still go out, and the failures are thrown
 * together at the end so the caller logs them.
 */
export async function sendActionNeededAlerts(list: readonly ActionNeededEmail[], deps: ActionAlertDeps): Promise<void> {
  if (!list.length) return;
  const seen = await deps.alerted();
  const fresh = list.filter(a => !seen.includes(a.id));
  const failed: unknown[] = [];
  for (const a of fresh) {
    const askKey = a.userId != null && a.order && a.deadline ? `ask:${a.userId}:${a.order}:${a.deadline}` : '';
    if (askKey && seen.includes(askKey)) {
      seen.push(a.id);
      await deps.save(seen);
      continue;
    }
    const order = a.userId != null && a.order ? await deps.findOrder(a.userId, a.order) : undefined;
    deps.log?.(`[email-action-needed] platform=${a.platform} order=${order ? 'matched' : 'unmatched'} deadline=${a.deadline ? 'yes' : 'no'} user=${a.userId ?? 'none'}`);
    // Never to everyone: a priority push needs an owner (the plan only lists emails with one).
    if (a.userId == null) continue;
    let sent: boolean | void;
    try {
      sent = await deps.push(a.userId, a, actionNeededText(a, order));
    } catch (e) {
      failed.push(e);
      deps.log?.(`[email-action-needed] push failed platform=${a.platform} user=${a.userId}`);
      continue;
    }
    if (sent === false) {
      deps.log?.(`[email-action-needed] push not sent platform=${a.platform} user=${a.userId}`);
      continue;
    }
    seen.push(a.id);
    if (askKey) seen.push(askKey);
    await deps.save(seen);
  }
  if (failed.length) throw new AggregateError(failed, `${failed.length} action-needed push(es) failed`);
}

/**
 * One log line per email the import could not take, with no names,
 * addresses, order numbers or item titles, so the error digest can count
 * parse misses without reading anyone's mail.
 */
export function parseMissLine(h: HeldEmail): string {
  return `[email-parse-miss] platform=${h.platform} kind=${h.kind} reason=${h.reason} user=${h.userId ?? 'none'}`;
}

const REASON_TEXT: Record<HoldReason, string> = {
  unassigned: 'no Email Routing address matches',
  ambiguous: 'more than one user matches',
  'needs-review': 'not acted on yet: later mail or inbox triage settles it',
  'action-needed': 'the store needs an answer',
  'no-commitment': 'no matching BuyingGroup commitment',
  'partial-cancel': 'some items cancelled: adjust the order and its links',
  'partial-cancel-already': 'some items cancelled: adjust the order and its links',
  'partial-cancel-applied': 'some items cancelled: its links are reduced, fix the order cost',
  'locked-order': 'cancellation for a locked order: check it',
  'new-store': 'new store: import it once on the Email tab and the tracker will know it',
  'no-order-number': 'no order number found',
  'waiting-for-order': 'waiting for its order email',
  'no-matching-order': 'no matching order after 2 days',
};

/** Pushover text for emails left in the inbox. Platform, kind and reason only. */
export function heldSummary(held: readonly HeldEmail[]): string {
  const counts = new Map<string, number>();
  for (const h of held) {
    const k = `${h.platform} ${h.kind}: ${REASON_TEXT[h.reason]}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const lines = [...counts].map(([k, n]) => (n > 1 ? `${n}× ${k}` : k));
  return `${held.length} order email${held.length === 1 ? '' : 's'} need${held.length === 1 ? 's' : ''} a look in Import › Email:\n${lines.join('\n')}`;
}

/**
 * Pushover text for orders that shipped with no tracking number in the email.
 * Amazon never puts the carrier number in its emails. For the account the
 * sidecar and Brave extension use it is looked up automatically
 * (lib/amazonTracking.ts); other users' Amazon orders get this note.
 */
export function trackingNudgeText(list: readonly Pick<ShippedNoTracking, 'platform'>[]): string {
  const counts = new Map<string, number>();
  for (const x of list) counts.set(x.platform, (counts.get(x.platform) ?? 0) + 1);
  const lines: string[] = [];
  for (const [platform, n] of counts) {
    const orders = `${n} ${platform} order${n === 1 ? '' : 's'}`;
    lines.push(platform === 'Amazon'
      ? `${orders} shipped. Amazon's email has no tracking number: open the order on Amazon (Track package) and add it.`
      : `${orders} shipped, but the email had no tracking number. Check the order page.`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Walmart refund emails
// ---------------------------------------------------------------------------

export type RefundAction = 'cancelled' | 'partial' | 'return_refunded' | 'return_created' | 'duplicate' | 'held';

/** One log line per refund email: enums and ids only, never the order number, items or amount. */
export function refundLine(reason: RefundReason, action: RefundAction, orderId: number | null | undefined, userId: number | null): string {
  return `[email-refund] platform=Walmart reason=${reason} action=${action} order=${orderId ?? '-'} user=${userId ?? 'none'}`;
}

/** The externalKey of the return row an email makes (or the marker kept in a marked row's notes): the same email never acts twice. */
export const refundKey = (messageId: string): string => `email-refund:${createHash('sha256').update(messageId).digest('hex').slice(0, 16)}`;

export type RefundableReturn = { id: number; status: string; refundAmount: number | null; externalKey: string | null; notes: string | null; itemName?: string | null; quantity?: number };

export type ReturnRefundPlan =
  | { kind: 'noop' }                                             // this email already acted
  | { kind: 'duplicate' }                                        // the order already has a refunded return for this item or amount: record nothing
  | { kind: 'mark'; id: number; notes: string }                  // an open return becomes refunded
  | { kind: 'create' }                                           // a one-unit order with no live return: a refunded one is made
  | { kind: 'hold' };                                            // can't tell which return, or no amount

const OPEN_RETURN = new Set(['requested', 'in_transit', 'received']);
// Words that name no product: stop words, the placeholder names ("Walmart order"), pack and count words.
const FILLER_WORDS = new Set(['the', 'and', 'for', 'with', 'by', 'of', 'an', 'to', 'in', 'on', 'from', 'deal', 'pack', 'set', 'new', 'item', 'items', 'order', 'walmart', 'more', 'count', 'pcs', 'piece', 'pieces', 'size', 'each', 'gen', 'generation']);
// Words that tell two products of one line apart no better than a brand does.
const COLOUR_WORDS = new Set(['black', 'white', 'silver', 'gray', 'grey', 'blue', 'red', 'green', 'pink', 'purple', 'gold', 'rose', 'yellow', 'orange', 'brown', 'beige', 'navy', 'teal', 'clear', 'midnight', 'starlight', 'graphite', 'charcoal', 'ivory', 'cream', 'tan', 'bronze', 'copper', 'multicolor']);
const SIZE_WORDS = new Set(['small', 'medium', 'large', 'xs', 'xl', 'xxl', 'inch', 'inches', 'oz', 'ounce', 'ounces', 'lb', 'lbs', 'qt', 'quart', 'gal', 'gallon', 'ml', 'liter', 'mm', 'cm', 'gb', 'tb']);
// A size or count with its unit: 40mm, 2qt, 64gb, 1500w, x2. A bare number is kept: it is often the model (AirPods 4, Series 10).
const MEASURE = /^(?:x\d+|\d+[a-z]{1,4})$/;
// A generation: "2nd" is the "2" of "AirPods Pro 2".
const ORDINAL = /^(\d+)(?:st|nd|rd|th)$/;
const nameWords = (x: string | null | undefined): string[] =>
  String(x ?? '').toLowerCase().split(/[^a-z0-9]+/).map(w => w.replace(ORDINAL, '$1'))
    .filter(w => (w.length >= 2 || /^\d$/.test(w)) && !FILLER_WORDS.has(w) && !MEASURE.test(w));

/**
 * Whether two item names are one product. null: one side gives no name (missing, or only filler such as "Walmart order"),
 * so there is nothing to compare. Otherwise brand (the first word, when both names start with it), colour and size words
 * are set aside, and every remaining word of the shorter name must be in the other (model numbers such as M2, 4 or 10
 * count). A name left with no distinctive word can't be told apart: false, never a guess.
 */
export function sameItemName(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const wa = nameWords(a), wb = nameWords(b);
  if (!wa.length || !wb.length) return null;
  const brand = wa[0] === wb[0] ? wa[0] : null;
  const distinct = (ws: string[]) => new Set(ws.filter(w => w !== brand && !COLOUR_WORDS.has(w) && !SIZE_WORDS.has(w)));
  const da = distinct(wa), db = distinct(wb);
  if (!da.size || !db.size) return false;
  const [small, big] = da.size <= db.size ? [da, db] : [db, da];
  return [...small].every(w => big.has(w));
}

/**
 * What a Walmart return-refund email does to its order's returns. One open return is marked refunded; two or more
 * open need the amount to match exactly one's recorded refund, else a person decides. When both name an item, the
 * return picked must name the same one (sameItemName), else a person decides. While a return is open, a refunded
 * return with this same amount, or with no amount, makes the email ambiguous (a second email for that refund, or the
 * open return's own refund of the same figure): a person decides. Item names
 * don't settle it, since a return made by hand or by the BG sync carries the deal's name, not Walmart's. With none
 * open, a refunded return with this amount, when the refunded returns cover every unit, means the money is recorded
 * ("We received your return" and "Refund for your return" are two emails for one refund): nothing is written.
 * The same amount is a duplicate only when, as well, the refunds recorded plus this one would come to more than the order
 * cost (two $25 refunds on a $50 order are both real). Anything else is held (a second return, or a different figure).
 * Only a one-unit order with no return (a cancelled one aside) opens a refunded one: a created return is one unit, and
 * a rejected return still holds its units, so a new row would not be counted.
 */
/** Dollars (costs and refunds are dollar amounts) a same-amount refund must put the order past its cost before it is a duplicate:
 *  tax rounded per unit can put real refunds a few cents over the cost, and a real refund must never be deleted. */
export const DUPLICATE_OVER_COST_MARGIN = 1.0;

export function planReturnRefund(r: Pick<RefundEmail, 'messageId' | 'amount'> & { item?: string }, returns: readonly RefundableReturn[], units = 1, cost: number | null = null): ReturnRefundPlan {
  const key = refundKey(r.messageId);
  if (returns.some(x => x.externalKey === key || x.notes?.includes(key))) return { kind: 'noop' };
  if (!(r.amount > 0)) return { kind: 'hold' };
  const sameAmount = (x: RefundableReturn) => x.refundAmount != null && Math.abs(x.refundAmount - r.amount) < 0.005;
  const open = returns.filter(x => OPEN_RETURN.has(x.status));
  const refunded = returns.filter(x => x.status === 'refunded');
  if (open.length) {
    // Never a duplicate while a return is open: the email may be the open return's own refund of the same figure, and
    // dropping it would lose that refund. Never a mark either: it may be a second email for the refunded one. A refunded
    // return with no amount recorded may be that same refund too.
    if (refunded.some(x => x.refundAmount == null || sameAmount(x))) return { kind: 'hold' };
    const pick = open.length === 1 ? open[0] : (() => { const m = open.filter(sameAmount); return m.length === 1 ? m[0] : null; })();
    if (!pick || sameItemName(pick.itemName, r.item) === false) return { kind: 'hold' };
    return { kind: 'mark', id: pick.id, notes: [pick.notes, key].filter(Boolean).join('\n') };
  }
  if (!refunded.length) return units === 1 && returns.every(x => x.status === 'cancelled') ? { kind: 'create' } : { kind: 'hold' };
  // A duplicate only when the same amount is already recorded AND the refunded returns cover every unit AND the money recorded
  // plus this would be more than a dollar past the order cost: otherwise it may be a real second refund, held, never deleted.
  const covered = refunded.reduce((n, x) => n + (x.quantity ?? 1), 0) >= units;
  const recorded = refunded.reduce((n, x) => n + (x.refundAmount ?? 0), 0);
  const overCost = cost != null && cost > 0 && recorded + r.amount > cost + DUPLICATE_OVER_COST_MARGIN;
  return covered && overCost && refunded.some(sameAmount) ? { kind: 'duplicate' } : { kind: 'hold' };
}

/** Pushover text for return refunds recorded from their email. Tracker ids and amounts, never order numbers or items. */
export function refundNoteText(notes: readonly { orderId: number; amount: number; created: boolean }[]): string {
  return notes.map(n => `Walmart return refund of $${n.amount.toFixed(2)} ${n.created ? 'recorded as a new return' : 'marked on the open return'} for order #${n.orderId}.`).join('\n');
}
