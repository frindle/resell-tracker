// The one place an order's profit is worked out. Analytics totals (calcStats),
// the home page, the orders list and the order form preview all call this, so
// they can't drift apart again (each used to do its own arithmetic, and only
// calcStats knew about partly sent gift card orders).
//
//   cost    = cost + shipping + insurance - returnedCost   (returned units are out of salePrice too)
//   credits = cashback + portal cashback (both less the returned share: keptCashback) + Amex offer dollars
//   sale    = salePrice less a short pay; with a BuyingGroup claim paid, what the group paid (paidSale)
//
// The Costco member reward (Costco cash) is NOT a credit: like card points it
// is a rewards balance, counted beside points and kept out of profit.
//   profit  = sale - share × (cost - credits) - commissions
//
// Commissions owed to a person for placing the order (lib/books/commission.ts) are a flat expense of the order: they are NOT scaled by
// share (a person is owed the full amount whatever part of a gift card order was sent), and they count from the moment they are
// recorded, paid or not.
//
// share is the part of a gift card order sent to Card Center, by face value
// (lib/giftCardShare.ts). salePrice only covers the sent cards; the rest is
// still inventory. Orders without gift cards have share 1.
import { submittedShare, type CardForShare } from './giftCardShare.ts';
import { ratesOn, type RateEntry } from './cardRates.ts';
import { editedCashback } from './storeCard.ts';

export type OrderMoney = CashbackMoney & {
  salePrice: number | null;
  /** Dollars the group paid under salePrice on a finished order (Order.bgShortPaid): profit uses what was paid. */
  bgShortPaid?: number | null;
  /** Normal payout received. Read only beside a claim. */
  bgPaidAmount?: number | null;
  /** Marked paid in full. Read only beside a claim. */
  salePriceSynced?: boolean;
  /** What a BuyingGroup claim paid (Order.bgClaimPaidAmount); never part of bgPaidAmount (lib/bgClaimsRun.ts). */
  bgClaimPaidAmount?: number | null;
  amexOfferDollars?: number | null;
  /** Costco Executive reward (lib/costcoReward.ts). Counted like points: reported as `reward`, never in profit. */
  memberReward?: number | null;
  giftCards?: readonly CardForShare[] | null;
  /** Commissions owed on this order, in cents each (OrderCommission rows). */
  commissions?: readonly { amountCents: number }[] | null;
};

type Spend = { cost: number; shippingCost: number; insuranceCost?: number | null; returnedCost?: number | null };

export type CashbackMoney = Spend & {
  cashbackAmount: number;
  portalCashback?: number | null;
  /** The card and the inputs of its rate, only to tell a cashback saved after the return (savedNet). */
  card?: { id?: number; rewardsRate?: number | null; rateHistory?: RateEntry[]; excludeShippingFromCashback?: boolean } | null;
  orderDate?: string | Date;
  noRushBonusPercent?: number | null;
  delayedShipping?: boolean;
};

/**
 * Share of an order's spend that stayed spent after returns: 1 with no returns,
 * 0 once all of it was refunded. A refund reverses the card charge, and the
 * issuer takes back the points and cashback it earned, so both follow this share.
 */
export function keptShare(o: Spend): number {
  const returned = o.returnedCost ?? 0;
  const spend = o.cost + o.shippingCost + (o.insuranceCost ?? 0);
  if (returned <= 0 || spend <= 0) return 1;
  return Math.max(0, 1 - returned / spend);
}

/** The order form used to save card cashback with the returned units already out. Such an amount is not reduced again. */
function savedNet(o: CashbackMoney): boolean {
  const rate = o.card ? ratesOn(o.card, o.orderDate).rewardsRate : null;
  if (!o.card || rate == null) return false;
  const at = (cost: number) => editedCashback({
    cost, shipping: o.shippingCost, insurance: o.insuranceCost ?? 0, rate, excludeShipping: !!o.card!.excludeShippingFromCashback,
    cardId: o.card!.id ?? 0, delayedShipping: !!o.delayedShipping, noRushBonusPercent: o.noRushBonusPercent,
  });
  const net = at(o.cost - (o.returnedCost ?? 0));
  return Math.abs(o.cashbackAmount - net) < 0.005 && Math.abs(at(o.cost) - net) >= 0.005;
}

/** Card and portal cashback less the returned share (dollars, whole cents). The order keeps the full amounts; the books read this too. */
export function keptCashback(o: CashbackMoney): { card: number; portal: number } {
  const kept = keptShare(o);
  const portal = o.portalCashback ?? 0;
  if (kept === 1) return { card: o.cashbackAmount, portal };
  const cut = (n: number) => Math.round(n * kept * 100) / 100;
  return { card: savedNet(o) ? o.cashbackAmount : cut(o.cashbackAmount), portal: cut(portal) };
}

/** Sale dollars. A paid claim is the group's final word on the order (lib/paymentStatus.ts, and the books): the sale is what it paid in all. */
function paidSale(o: OrderMoney): number {
  const claim = o.bgClaimPaidAmount ?? 0;
  if (claim > 0) {
    if (o.salePrice != null && o.salePriceSynced && o.bgPaidAmount == null) return Math.max(o.salePrice, claim); // marked paid by hand, no amount
    return (o.bgPaidAmount ?? 0) + claim;
  }
  return Math.max(0, (o.salePrice ?? 0) - (o.salePrice != null && o.bgShortPaid ? o.bgShortPaid : 0));
}

export type OrderPnl = {
  /** Sold share of the order, 0..1. */
  share: number;
  sale: number;
  /** Cost after returns, scaled to the share. */
  cost: number;
  /** Cashback, portal and Amex dollars, scaled to the share. */
  credits: number;
  /** Costco cash (member reward) dollars, scaled to the share. Not part of credits or profit. */
  reward: number;
  /** Commissions owed on the order, dollars (not scaled by share). */
  commission: number;
  /** cost - credits + commission: the effective cost of what was sold. */
  effCost: number;
  profit: number;
};

export function orderPnl(o: OrderMoney): OrderPnl {
  const share = submittedShare(o.giftCards);
  const sale = paidSale(o);
  const cashback = keptCashback(o);
  const cost = (o.cost + o.shippingCost + (o.insuranceCost ?? 0) - (o.returnedCost ?? 0)) * share;
  const credits = (cashback.card + cashback.portal + (o.amexOfferDollars ?? 0)) * share;
  const reward = (o.memberReward ?? 0) * share;
  const commission = (o.commissions ?? []).reduce((n, c) => n + c.amountCents, 0) / 100;
  return { share, sale, cost, credits, reward, commission, effCost: cost - credits + commission, profit: sale - cost + credits - commission };
}
