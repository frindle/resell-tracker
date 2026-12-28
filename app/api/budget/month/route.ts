import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { getMonthPayload } from '@/lib/budget/monthService';
import { monthParam } from '@/lib/budget/validate';
import { laDay, monthOf } from '@/lib/books/dates';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const m = req.nextUrl.searchParams.get('month');
    return Response.json(await getMonthPayload(userId, m == null ? monthOf(laDay(new Date())) : monthParam(m)));
  });
}
