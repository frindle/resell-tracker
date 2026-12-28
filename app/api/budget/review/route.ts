import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { loadReview } from '@/lib/budget/review';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const raw = req.nextUrl.searchParams.get('limit');
    const limit = raw == null ? 100 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 300) throw new BudgetError(400, 'limit must be 1 to 300');
    return Response.json(await loadReview(userId, limit));
  });
}
