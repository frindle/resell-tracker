// Priority (tiered) payouts, judged on when the carrier delivered, plus the commitments page's "linked but not
// shipped" count. Pure, unit tested. The tier rules live in lib/bgPayoutTiers.ts and lib/bgTierMismatch.ts.
import { tierEarned, type BgTier } from './bgPayoutTiers.ts';
import { earnedOnDay } from './bgTierMismatch.ts';

const CENT = 0.005;
const DAY_MS = 24 * 60 * 60 * 1000;

// Days after a delivery that made a faster tier before an unpaid order is called late. BG pays well inside this:
// the order sync already treats a BG receipt as overdue after 14 days (lib/bgSync.ts), and the payout watch calls
// a payment request stale after the same 14 (lib/bgPayoutWatch.ts); a deposit follows the payout by 0-3 days.
// Live orders took a median 3 and a 90th percentile of 9 days from order date to credit, transit included,
// so 14 leaves a margin over the slow end without waiting weeks.
export const PAYMENT_LATE_DAYS = 14;
// Deliveries older than this are history, not worth an alert the first time the check runs.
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
 * Check (a): the tier the delivery earned is above what BG pays. Null when paid right, when no faster tier exists,
 * or when the commission matches a BG-label tier (the units may have gone on BG's label).
 */
export function underpaidByDelivery(tiers: readonly BgTier[], commission: number, carrierDeliveredAt: Date | null, fulfilledAt: Date | null): BgTier | null {
  if (!tiers.some(t => !t.isLabel && !t.isBase)) return null;
  if (tiers.some(t => t.isLabel && Math.abs(t.commission - commission) < CENT)) return null;
  const t = tierEarnedBy(tiers, carrierDeliveredAt, fulfilledAt);
  return t && t.commission > commission + CENT ? t : null;
}

export type PayoutLate = { tier: BgTier; deliveredAt: Date; days: number };

/**
 * Check (b): delivered inside a faster tier's deadline, yet an order carrying it has no payment (bgPaidAt null)
 * PAYMENT_LATE_DAYS after the delivery. Null when there is no faster tier, nothing earned it, it is paid, the
 * delivery is unknown, or it is too recent or too old.
 */
export function paymentLate(input: {
  tiers: readonly BgTier[];
  carrierDeliveredAt: Date | null;
  fulfilledAt: Date | null;
  /** bgPaidAt of every linked order. */
  paidAts: readonly (Date | null)[];
  now: Date;
}): PayoutLate | null {
  const { tiers, carrierDeliveredAt, fulfilledAt, paidAts, now } = input;
  if (!paidAts.length || paidAts.every(p => p != null)) return null;
  const deliveredAt = carrierDeliveredAt ?? fulfilledAt;
  if (!deliveredAt) return null;
  const tier = tierEarnedBy(tiers, carrierDeliveredAt, fulfilledAt);
  if (!tier || tier.isBase) return null;
  const days = Math.floor((now.getTime() - deliveredAt.getTime()) / DAY_MS);
  if (days < PAYMENT_LATE_DAYS || days > PAYMENT_WATCH_DAYS) return null;
  return { tier, deliveredAt, days };
}

export function payoutLateText(dealTitle: string, commitmentId: string, late: PayoutLate): string {
  const day = late.deliveredAt.toISOString().slice(0, 10);
  return `${dealTitle.slice(0, 60)} (${commitmentId}): delivered ${day}, inside the ${late.tier.label} deadline, ` +
    `and BuyingGroup has not paid ${late.days} days later (alert after ${PAYMENT_LATE_DAYS}).`;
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
