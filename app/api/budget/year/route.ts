import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getYear } from '@/lib/budget/monthService';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const raw = req.nextUrl.searchParams.get('year') ?? '';
    if (!/^20\d\d$/.test(raw)) throw new BudgetError(400, 'year must look like 2027');
    return Response.json(await getYear(userId, Number(raw)));
  });
}
