// Priority (tiered) payouts, judged on when the carrier delivered, plus the commitments page's unit breakdown.
// Pure, unit tested. The tier rules live in lib/bgPayoutTiers.ts and lib/bgTierMismatch.ts.
import { tierEarned, TIER_GRACE_MS, type BgTier } from './bgPayoutTiers.ts';
import { earnedOnDay } from './bgTierMismatch.ts';

const CENT = 0.005;
const DAY_MS = 24 * 60 * 60 * 1000;

// When BG should have paid a delivery, and how long past that before the user opens a dispute. The repo states no
// BG dispute window, so both are chosen here. Payout: the order sync treats a BG receipt as overdue after 14 days
// (lib/bgSync.ts) and lib/orderActions.ts chases a delivered, uncredited order after 7; live orders took a median
// of 3 and a 90th percentile of 9 days from order date to credit, transit included, and a deposit follows a payout
// by 0-3 days. So a payout is expected 7 days after delivery, with a 7 day margin before a dispute (14 in all, the
// cutoff the order sync already uses for an overdue receipt).
export const EXPECTED_PAYOUT_DAYS = 7;
export const DISPUTE_MARGIN_DAYS = 7;
// Pushover only for deliveries this recent; older cases still show on the page but are not worth an alert the
// first time the back-check runs over past commitments.
export const PAYMENT_WATCH_DAYS = 60;
// A tier deadline this close makes an unshipped linked unit urgent on the commitments page.
export const UNSHIPPED_URGENT_DAYS = 3;

/**
 * The tier a delivery earned. With a carrier delivery date the tier is decided by that calendar day (as
 * lib/bgTierMismatch.ts does); without one it falls back to the instant BG marked the commitment fulfilled.
 */
export function tierEarnedBy(tiers: readonly BgTier[], carrierDeliveredAt: Date | null, fulfilledAt: Date | null): BgTier | null {
  if (carrierDeliveredAt) return earnedOnDay(tiers, carrierDeliveredAt.toISOString().slice(0, 10));
  return fulfilledAt ? tierEarned(tiers, fulfilledAt) : null;
}

/**
 * The tier the delivery earned is above what BG pays. Null when paid right, when no faster tier exists, or when
 * the commission matches a BG-label tier (the units may have gone on BG's label).
 */
export function underpaidByDelivery(tiers: readonly BgTier[], commission: number, carrierDeliveredAt: Date | null, fulfilledAt: Date | null): BgTier | null {
  if (!tiers.some(t => !t.isLabel && !t.isBase)) return null;
  if (tiers.some(t => t.isLabel && Math.abs(t.commission - commission) < CENT)) return null;
  const t = tierEarnedBy(tiers, carrierDeliveredAt, fulfilledAt);
  return t && t.commission > commission + CENT ? t : null;
}

export type PaymentState = 'paid' | 'below_tier' | 'unpaid';
export type PaymentCheck = {
  state: PaymentState;
  tier: BgTier;
  deliveredAt: Date;
  /** Day a payout is expected (delivery + EXPECTED_PAYOUT_DAYS). */
  expectedBy: Date;
  /** Day to open a dispute (expected + DISPUTE_MARGIN_DAYS). */
  disputeOn: Date;
  disputeDue: boolean;
  /** A real problem now: unpaid past the expected day, or paid below the tier once BG had a day to fix it. */
  issue: boolean;
  /** Dollars owed: the whole unit payout x the unpaid units when unpaid, else the tier difference x units when paid low. */
  owed: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Delivered inside a faster tier's deadline (carrier date, else BG's fulfilled time): was it paid, and at the
 * tier it earned? Null when there is no faster tier, nothing earned one, or the delivery is unknown.
 */
export function paymentCheck(input: {
  tiers: readonly BgTier[];
  commission: number;
  units: number;
  carrierDeliveredAt: Date | null;
  fulfilledAt: Date | null;
  /** Every linked order: its units on this commitment and its bgPaidAt. */
  links: readonly { quantity: number; paidAt: Date | null }[];
  now: Date;
}): PaymentCheck | null {
  const { tiers, commission, units, carrierDeliveredAt, fulfilledAt, links, now } = input;
  const deliveredAt = carrierDeliveredAt ?? fulfilledAt;
  if (!deliveredAt || !links.length) return null;
  const tier = tierEarnedBy(tiers, carrierDeliveredAt, fulfilledAt);
  if (!tier || tier.isBase) return null;
  const expectedBy = new Date(deliveredAt.getTime() + EXPECTED_PAYOUT_DAYS * DAY_MS);
  const disputeOn = new Date(expectedBy.getTime() + DISPUTE_MARGIN_DAYS * DAY_MS);
  const low = underpaidByDelivery(tiers, commission, carrierDeliveredAt, fulfilledAt);
  const graceOver = !!fulfilledAt && fulfilledAt.getTime() <= now.getTime() - TIER_GRACE_MS;
  let state: PaymentState = 'paid';
  let owed = 0;
  // Only the units on unpaid orders are owed in full; paid orders on the same commitment are not.
  const unpaidUnits = Math.min(units, links.reduce((n, l) => n + (l.paidAt == null ? l.quantity : 0), 0));
  if (links.some(l => l.paidAt == null)) {
    state = 'unpaid';
    owed = round2((tier.price + tier.commission) * unpaidUnits);
  } else if (low) {
    state = 'below_tier';
    owed = round2((low.commission - commission) * units);
  }
  const issue = state === 'unpaid' ? now.getTime() >= expectedBy.getTime() : state === 'below_tier' && graceOver;
  return { state, tier, deliveredAt, expectedBy, disputeOn, disputeDue: issue && now.getTime() >= disputeOn.getTime(), issue, owed };
}

export function disputeText(dealTitle: string, commitmentId: string, c: PaymentCheck): string {
  const day = c.deliveredAt.toISOString().slice(0, 10);
  const what = c.state === 'unpaid' ? 'has not paid it' : `pays below the ${c.tier.label} tier`;
  return `${dealTitle.slice(0, 60)} (${commitmentId}): delivered ${day}, inside the ${c.tier.label} deadline, and BuyingGroup ${what}. ` +
    `Time to open a dispute: $${c.owed.toFixed(2)} owed.`;
}

const hasTracking = (t: string | null | undefined) => String(t ?? '').split(',').some(n => n.trim() !== '');

/** Linked units whose order has no tracking number: counted as filled, but nothing has shipped. */
export function unshippedUnits(links: readonly { quantity: number; order: { trackingNumbers: string | null } }[]): number {
  return links.reduce((s, l) => s + (hasTracking(l.order.trackingNumbers) ? 0 : l.quantity), 0);
}

/** A tier deadline falls between now and UNSHIPPED_URGENT_DAYS from now. */
export function tierDueSoon(tiers: readonly BgTier[], now: Date): boolean {
  const end = now.getTime() + UNSHIPPED_URGENT_DAYS * DAY_MS;
  return tiers.some(t => !t.isLabel && t.deliverBy.getTime() >= now.getTime() && t.deliverBy.getTime() <= end);
}

export type UnitBreakdown = { committed: number; linked: number; unshipped: number; inTransit: number; delivered: number; short: number };

/**
 * Where each committed unit is. `delivered` is the larger of BG's fulfilled count and the units on orders whose every
 * tracking number the carrier delivered; `unshipped` links have no tracking; the rest of the linked units are in transit.
 */
export function unitBreakdown(input: {
  count: number;
  fulfilled: number;
  links: readonly { quantity: number; order: { trackingNumbers: string | null }; delivered: boolean }[];
  /** False for a closed commitment: nothing is short. */
  open: boolean;
}): UnitBreakdown {
  const linked = input.links.reduce((s, l) => s + l.quantity, 0);
  const carrier = input.links.reduce((s, l) => s + (l.delivered ? l.quantity : 0), 0);
  const delivered = Math.min(linked, Math.max(input.fulfilled, carrier));
  const unshipped = Math.min(unshippedUnits(input.links.filter(l => !l.delivered)), linked - delivered);
  return {
    committed: input.count, linked, delivered, unshipped,
    inTransit: Math.max(0, linked - delivered - unshipped),
    short: input.open ? Math.max(0, input.count - linked) : 0,
  };
}

/** Rows that need action first (short or unshipped), the soonest deadline first; the rest keep their order. */
export function sortForAction<T extends { needsAction: boolean; actionBy: string | null }>(rows: readonly T[]): T[] {
  const at = (r: T) => (r.actionBy ? Date.parse(r.actionBy) : Infinity);
  return rows.map((r, i) => ({ r, i }))
    .sort((a, b) => Number(b.r.needsAction) - Number(a.r.needsAction) || (a.r.needsAction ? at(a.r) - at(b.r) : 0) || a.i - b.i)
    .map(x => x.r);
}
