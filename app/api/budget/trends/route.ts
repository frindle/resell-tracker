import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getTrends } from '@/lib/budget/monthService';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const raw = req.nextUrl.searchParams.get('months') ?? '12';
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < 2 || n > 24) throw new BudgetError(400, 'months must be 2 to 24');
    return Response.json(await getTrends(userId, n));
  });
}
