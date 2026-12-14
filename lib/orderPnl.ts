// The one place an order's profit is worked out. Analytics totals (calcStats),
// the home page, the orders list and the order form preview all call this, so
// they can't drift apart again (each used to do its own arithmetic, and only
// calcStats knew about partly sent gift card orders).
//
//   cost    = cost + shipping + insurance - returnedCost   (returned units are out of salePrice too)
//   credits = cashback + portal cashback + Amex offer dollars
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

export type OrderMoney = {
  salePrice: number | null;
  /** Dollars the group paid under salePrice on a finished order (Order.bgShortPaid): profit uses what was paid. */
  bgShortPaid?: number | null;
  cost: number;
  shippingCost: number;
  insuranceCost?: number | null;
  returnedCost?: number | null;
  cashbackAmount: number;
  portalCashback?: number | null;
  amexOfferDollars?: number | null;
  /** Costco Executive reward (lib/costcoReward.ts). Counted like points: reported as `reward`, never in profit. */
  memberReward?: number | null;
  /** Retailer promo credit (Amazon Gift Card Reward): offsets cost like cashback. */
  retailerReward?: number | null;
  giftCards?: readonly CardForShare[] | null;
  /** Commissions owed on this order, in cents each (OrderCommission rows). */
  commissions?: readonly { amountCents: number }[] | null;
};

export type OrderPnl = {
  /** Sold share of the order, 0..1. */
  share: number;
  sale: number;
  /** Cost after returns, scaled to the share. */
  cost: number;
  /** Cashback, portal, Amex and retailer-reward dollars, scaled to the share. */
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
  const sale = Math.max(0, (o.salePrice ?? 0) - (o.salePrice != null && o.bgShortPaid ? o.bgShortPaid : 0));
  const cost = (o.cost + o.shippingCost + (o.insuranceCost ?? 0) - (o.returnedCost ?? 0)) * share;
  const credits = (o.cashbackAmount + (o.portalCashback ?? 0) + (o.amexOfferDollars ?? 0) + (o.retailerReward ?? 0)) * share;
  const reward = (o.memberReward ?? 0) * share;
  const commission = (o.commissions ?? []).reduce((n, c) => n + c.amountCents, 0) / 100;
  return { share, sale, cost, credits, reward, commission, effCost: cost - credits + commission, profit: sale - cost + credits - commission };
}
