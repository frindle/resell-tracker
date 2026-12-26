// What the dashboard and /api/analytics must select so calcMiles/calcStats see the store card's bonus: the order's No-Rush
// bonus and the card's id (lib/storeCard.ts). Both callers spread this in, so neither can drift.
export const STATS_MILES_SELECT = {
  noRushBonusPercent: true, delayedShipping: true,
  card: { select: { id: true, milesProgram: true, basePointsPerDollar: true, rewardsRate: true, excludeShippingFromCashback: true, rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } }, merchantRates: { select: { merchant: true, pointsPerDollar: true } } } },
} as const;

/** Everything calcStats reads off an order. One list for both pages: the dashboard's own copy once lacked bgShortPaid and showed more profit. */
export const STATS_ORDER_SELECT = {
  salePrice: true, bgShortPaid: true, bgPaidAmount: true, bgClaimPaidAmount: true, salePriceSynced: true,
  cost: true, shippingCost: true, insuranceCost: true, returnedCost: true, cashbackAmount: true, portalCashback: true,
  amexOfferDollars: true, memberReward: true, amexOfferPoints: true, orderDate: true, platform: true,
  ...STATS_MILES_SELECT,
  giftCards: { select: { value: true, ccSubmittedAt: true } },
  commissions: { select: { amountCents: true } },
} as const;
