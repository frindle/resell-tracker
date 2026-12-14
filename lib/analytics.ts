import { type CardForShare } from './giftCardShare.ts';
import { orderPnl } from './orderPnl.ts';
import { ratesOn, type RateEntry } from './cardRates.ts';
import { storeCardMilesRate } from './storeCard.ts';
export type PeriodKey =
  | 'current_month'
  | 'last_month'
  | 'current_quarter'
  | 'last_quarter'
  | 'ytd'
  | 'last_year';

export type DateRange = { start: Date; end: Date };

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function endOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function quarterStart(d: Date) {
  const q = Math.floor(d.getMonth() / 3);
  return new Date(d.getFullYear(), q * 3, 1);
}

function quarterEnd(d: Date) {
  const q = Math.floor(d.getMonth() / 3);
  return endOfDay(new Date(d.getFullYear(), q * 3 + 3, 0));
}

export function getRange(period: PeriodKey, now = new Date()): DateRange {
  const y = now.getFullYear();
  const m = now.getMonth();
  const d = now.getDate();

  switch (period) {
    case 'current_month':
      return { start: new Date(y, m, 1), end: endOfDay(now) };
    case 'last_month':
      return {
        start: new Date(y, m - 1, 1),
        end: endOfDay(new Date(y, m, 0)),
      };
    case 'current_quarter':
      return { start: quarterStart(now), end: endOfDay(now) };
    case 'last_quarter': {
      const lqStart = new Date(quarterStart(now));
      lqStart.setMonth(lqStart.getMonth() - 3);
      const lqEnd = new Date(quarterStart(now));
      lqEnd.setDate(lqEnd.getDate() - 1);
      return { start: lqStart, end: endOfDay(lqEnd) };
    }
    case 'ytd':
      return { start: new Date(y, 0, 1), end: endOfDay(now) };
    case 'last_year':
      return {
        start: new Date(y - 1, 0, 1),
        end: endOfDay(new Date(y - 1, 11, 31)),
      };
  }
}

// Same calendar window shifted back exactly one year
export function getPriorYearRange(period: PeriodKey, now = new Date()): DateRange {
  const range = getRange(period, now);
  const shift = (d: Date) => new Date(d.getFullYear() - 1, d.getMonth(), d.getDate(),
    d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds());
  return { start: shift(range.start), end: shift(range.end) };
}

export type PeriodStats = {
  revenue: number;
  cost: number;
  cashback: number;
  profit: number;
  orderCount: number;
  miles: number;
  milesByProgram: Record<string, number>;
  // What the points actually cost, in dollars, alongside the points themselves
  // (see centsPerPoint below for the definition and why it is negative more
  // often than not). Summed here rather than divided here on purpose: cost per
  // point is a ratio of totals, not an average of per-order ratios.
  // Costco cash (member reward) dollars: a rewards balance counted beside the
  // points, never in `profit` or `cashback`.
  costcoCash: number;
  pointCost: number;
  pointCostByProgram: Record<string, number>;
  // Loan interest + fees that posted in the period, in dollars, already
  // subtracted from `profit` (set by applyLoanCost; 0 until then).
  loanInterest: number;
};

export type OrderForStats = {
  salePrice: number | null;
  bgShortPaid?: number | null;
  cost: number;
  shippingCost: number;
  // Must be in the basis because returnedCost is prorated from
  // cost + shipping + insurance — netting it out of a cost that omitted
  // insurance would subtract money this total never added.
  insuranceCost?: number;
  // Cost basis of returned units (lib/orderReturns.ts). salePrice already
  // excludes them, so revenue and cost have to move together.
  returnedCost?: number;
  cashbackAmount: number;
  portalCashback: number | null;
  amexOfferDollars: number | null;
  // Costco Executive reward (Costco cash, lib/costcoReward.ts); counted like points, not in profit.
  memberReward?: number | null;
  retailerReward?: number | null;
  amexOfferPoints: number | null;
  platform: string;
  noRushBonusPercent?: number | null; // Amazon No-Rush bonus; stacks on the store card record only (lib/storeCard.ts)
  card: { id?: number; milesProgram: string | null; basePointsPerDollar: number | null; merchantRates: { merchant: string; pointsPerDollar: number }[]; rateHistory?: RateEntry[] } | null;
  // With a card rate history, the points multiplier in effect on this date.
  orderDate?: string | Date;
  // Gift card orders count only the submitted share of their cost, cashback
  // and points (lib/giftCardShare.ts); the unsent cards are still inventory.
  giftCards?: CardForShare[];
  /** Commissions owed on the order (cents each); they come off profit and count in cost (lib/orderPnl.ts). */
  commissions?: readonly { amountCents: number }[] | null;
};

/**
 * Share of an order's spend that stayed spent after returns: 1 with no returns,
 * 0 once all of it was refunded. A refund reverses the card charge, and the
 * issuer takes back the points it earned, so miles follow this share.
 */
export function keptShare(o: { cost: number; shippingCost: number; insuranceCost?: number | null; returnedCost?: number | null }): number {
  const returned = o.returnedCost ?? 0;
  const spend = o.cost + o.shippingCost + (o.insuranceCost ?? 0);
  if (returned <= 0 || spend <= 0) return 1;
  return Math.max(0, 1 - returned / spend);
}

export function calcMiles(o: Pick<OrderForStats, 'cost' | 'shippingCost' | 'insuranceCost' | 'returnedCost' | 'platform' | 'card' | 'orderDate' | 'noRushBonusPercent'>): number {
  if (!o.card) return 0;
  const rate = storeCardMilesRate(o.card, o.platform, o.noRushBonusPercent) ?? o.card.merchantRates.find(r => r.merchant.toLowerCase() === o.platform.toLowerCase())?.pointsPerDollar
    ?? ratesOn(o.card, o.orderDate).basePointsPerDollar
    ?? 0;
  return Math.floor((o.cost + o.shippingCost) * rate * keptShare(o));
}

/**
 * COST PER POINT — the definition this whole feature hangs on.
 *
 *   cost per point = (what the spend cost, net of everything) / points earned
 *                  = -(profit on that spend) / points earned, in cents
 *
 * i.e. the money actually given up to earn the points, after the resale
 * revenue and after cashback. That is the number a reseller means by "cpp":
 * buy $1,000 of goods on a 2x card, resell for $980, collect $15 cashback, and
 * the 2,000 points cost $5 -- 0.25 cents each.
 *
 * The obvious alternative -- gross spend divided by points -- was rejected
 * because it carries no information at all: it is just the inverse of the
 * card's earn rate, so a 2x card would read 50.00 cents/pt on every order
 * forever, no matter what happened to the order.
 *
 * Consequences of this definition, all deliberate:
 *
 *  - It goes NEGATIVE whenever the spend was profitable, which for a working
 *    reseller is most of the time. Negative means the points were free and
 *    the spend still made money. The page says so rather than clamping it,
 *    because clamping would hide the good case.
 *  - Cashback counts against the cost of the points (both the merchant
 *    cashback and the portal cashback), exactly as it counts toward profit.
 *  - Returns come out of both sides. `returnedCost` is netted out of the
 *    cost and `salePrice` already excludes the returned units, so a returned
 *    order contributes close to nothing to the outlay; issuers take back the
 *    points on a refund, so calcMiles() scales by keptShare() and a fully
 *    refunded order earns nothing. The denominator stays the same calcMiles()
 *    figure rendered next to it on the page, never a second points total.
 *  - Cancelled and ignoredByRule orders are not filtered here at all. They
 *    never reach calcStats: app/api/analytics/route.ts excludes them in the
 *    query, and 52e729d is the commit about what happens when two surfaces
 *    exclude different sets. Everything on the analytics page, cost per point
 *    included, is computed from that one array.
 *  - Orders that earned no points contribute neither cost nor points. Their
 *    spend is not the cost of anything point-shaped, and folding it in would
 *    make a card look expensive because of purchases made on a different one.
 */
export function centsPerPoint(pointCost: number, points: number): number | null {
  if (!points) return null;
  return (pointCost / points) * 100;
}

export function calcStats(orders: OrderForStats[]): PeriodStats {
  return orders.reduce<PeriodStats>(
    (acc, o) => {
      // One profit formula for every surface (lib/orderPnl.ts). salePrice only
      // covers submitted gift cards, so cost, cashback and points are scaled to
      // the same share; 1 for every order without gift cards.
      const { share, sale, cost: netCost, credits: cashback, reward, commission, profit: orderProfit } = orderPnl(o);
      // The cost-per-point numerator below is the negation of orderProfit
      // rather than re-derived, so it can never drift from the Profit figure.
      // A commission owed to a person is not what the points cost, so it is added back there.
      const m = share === 1 ? calcMiles(o) : Math.floor(calcMiles(o) * share);
      const program = o.card?.milesProgram ?? null;
      // The totals follow `miles` (every order that earned anything); the
      // per-program buckets follow `milesByProgram` (only orders on a card
      // with a named program). Keeping each numerator on the same footing as
      // the denominator it will be divided by is the whole point.
      const earnedPoints = m > 0;
      // MGCP orders always break even, so their profit/loss is excluded from
      // the cost-per-point numerator (treated as $0) while still counting
      // toward the P&L totals and the points earned.
      const pointCostContribution = o.platform.toLowerCase() === 'mgcp' ? 0 : -(orderProfit + commission);
      const milesByProgram: Record<string, number> = { ...acc.milesByProgram };
      const pointCostByProgram: Record<string, number> = { ...acc.pointCostByProgram };
      if (earnedPoints && program) {
        milesByProgram[program] = (milesByProgram[program] ?? 0) + m;
        pointCostByProgram[program] = (pointCostByProgram[program] ?? 0) + pointCostContribution;
      }
      return {
        revenue: acc.revenue + sale,
        cost: acc.cost + netCost + commission,
        cashback: acc.cashback + cashback,
        profit: acc.profit + orderProfit,
        costcoCash: acc.costcoCash + reward,
        orderCount: acc.orderCount + 1,
        miles: acc.miles + m,
        milesByProgram,
        pointCost: acc.pointCost + (earnedPoints ? pointCostContribution : 0),
        pointCostByProgram,
        loanInterest: 0,
      };
    },
    { revenue: 0, cost: 0, cashback: 0, profit: 0, orderCount: 0, miles: 0, milesByProgram: {}, costcoCash: 0, pointCost: 0, pointCostByProgram: {}, loanInterest: 0 },
  );
}

/**
 * Take a period's loan interest + fees (integer cents, from
 * sumLoanCostCents in lib/loans.ts) off its order profit. The home page and
 * /api/analytics both go through this so their Profit figures cannot drift.
 * Borrowed principal is not income and repayment is not a cost, so only
 * interest + fees are passed in. Revenue/cost/cashback are left alone.
 */
export function applyLoanCost(stats: PeriodStats, loanCostCents: number): PeriodStats {
  if (!loanCostCents) return stats;
  const dollars = loanCostCents / 100;
  return { ...stats, profit: stats.profit - dollars, loanInterest: dollars };
}

export const PERIOD_LABELS: Record<PeriodKey, string> = {
  current_month:   'This Month',
  last_month:      'Last Month',
  current_quarter: 'This Quarter',
  last_quarter:    'Last Quarter',
  ytd:             'Year to Date',
  last_year:       'Last Year',
};
