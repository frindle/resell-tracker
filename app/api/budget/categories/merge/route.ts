import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { mergeCategories } from '@/lib/budget/categories';
import { exclusive } from '@/lib/books/exclusive';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const { fromId, toId } = (await req.json().catch(() => null)) ?? {};
    if (!Number.isInteger(fromId) || !Number.isInteger(toId)) throw new BudgetError(400, 'fromId and toId must be ids');
    return Response.json(await exclusive(userId, () => mergeCategories(userId, fromId, toId)));
  });
}
