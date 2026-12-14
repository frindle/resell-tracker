import { STATS_MILES_SELECT } from '@/lib/statsSelect';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { PNL_ORDER_WHERE } from '@/lib/pnlFilter';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { getRange, getPriorYearRange, calcStats, applyLoanCost, PERIOD_LABELS } from '@/lib/analytics';
import { loadLoans } from '@/lib/loanData';
import { sumLoanCostCents, loanCostByMonth } from '@/lib/loans';
import { bloomPossible } from '@/lib/bloomInvoiceService';
import { ANALYTICS_PERIODS as PERIODS } from '@/lib/analyticsBloom';

const SELECT = {
  salePrice: true, bgShortPaid: true, cost: true, shippingCost: true, insuranceCost: true, returnedCost: true, cashbackAmount: true, portalCashback: true, amexOfferDollars: true, memberReward: true, retailerReward: true, amexOfferPoints: true, orderDate: true, platform: true,
  ...STATS_MILES_SELECT,
  giftCards: true,
  commissions: { select: { amountCents: true } },
};


export async function GET() {
  try {
  const userId = await getSessionUserId();
  // Which orders count (cancelled, ignored, all-unsubmitted Card Center) is
  // PNL_ORDER_WHERE, shared with the dashboard so the two pages agree.
  const userFilter = userId ? { userId } : { userId: null };
  const now = new Date();
  const loans = await loadLoans(userId);
  // Reselling only. Bloom Ledger (invoices plus the month still running, read live and slow) comes from
  // /api/analytics/bloom, so this route never waits on, or touches, the ledger.
  const bloom = await bloomPossible(userId);
  const loanCost = (r: { start: Date; end: Date }) => sumLoanCostCents(loans, r.start, r.end, now).totalCents;

  const results = await Promise.all(
    PERIODS.map(async period => {
      const range = getRange(period, now);
      const prior = getPriorYearRange(period, now);

      const [current, comparison] = await Promise.all([
        prisma.order.findMany({ where: { ...userFilter, ...PNL_ORDER_WHERE, orderDate: { gte: range.start, lte: range.end } }, select: SELECT }),
        prisma.order.findMany({ where: { ...userFilter, ...PNL_ORDER_WHERE, orderDate: { gte: prior.start, lte: prior.end } }, select: SELECT }),
      ]);

      return {
        period,
        label: PERIOD_LABELS[period],
        range: { start: range.start.toISOString(), end: range.end.toISOString() },
        current: applyLoanCost(calcStats(current), loanCost(range)),
        comparison: applyLoanCost(calcStats(comparison), loanCost(prior)),
      };
    }),
  );

  const monthlyStart = new Date(now.getFullYear() - 2, now.getMonth(), 1);
  const monthlyRows = await prisma.order.findMany({
    where: { ...userFilter, ...PNL_ORDER_WHERE, orderDate: { gte: monthlyStart } },
    select: SELECT,
    orderBy: { orderDate: 'asc' },
  });

  // Bucket by month and run the SAME calcStats the period cards use. Hand-rolling
  // the sum here is how the chart drifted from the cards — it silently omitted
  // insuranceCost, returnedCost and portalCashback.
  const monthlyBuckets: Record<string, typeof monthlyRows> = {};
  for (const o of monthlyRows) {
    const key = `${o.orderDate.getFullYear()}-${String(o.orderDate.getMonth() + 1).padStart(2, '0')}`;
    (monthlyBuckets[key] ??= []).push(o);
  }

  // Interest by month, so a month with loan cost but no orders still shows up
  // and each month's profit matches what the period cards subtract.
  const interestByMonth = loanCostByMonth(loans, monthlyStart, now, now);
  const months = [...new Set([...Object.keys(monthlyBuckets), ...Object.keys(interestByMonth)])].sort();
  const resellMonthly = months.map(month => {
    const s = applyLoanCost(calcStats(monthlyBuckets[month] ?? []), interestByMonth[month] ?? 0);
    return { month, revenue: s.revenue, cost: s.cost, cashback: s.cashback, interest: s.loanInterest, profit: s.profit, miles: s.miles, count: s.orderCount };
  });
  return Response.json({ periods: results, monthly: resellMonthly, bloomPossible: bloom.possible, storedInvoiceCount: bloom.storedCount });
  } catch (e) {
    reportRouteFailure('app/api/analytics/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
