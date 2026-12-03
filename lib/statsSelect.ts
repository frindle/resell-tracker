// What the dashboard and /api/analytics must select so calcMiles/calcStats see the store card's bonus: the order's No-Rush
// bonus and the card's id (lib/storeCard.ts). Both callers spread this in, so neither can drift.
export const STATS_MILES_SELECT = {
  noRushBonusPercent: true,
  card: { select: { id: true, milesProgram: true, basePointsPerDollar: true, rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } }, merchantRates: { select: { merchant: true, pointsPerDollar: true } } } },
} as const;
