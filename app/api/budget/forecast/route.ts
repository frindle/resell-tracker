import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getForecast } from '@/lib/budget/forecastService';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const days = Number(req.nextUrl.searchParams.get('days') ?? 30);
    if (days !== 30 && days !== 60) throw new BudgetError(400, 'days must be 30 or 60');
    return Response.json(await getForecast(userId, days));
  });
}
