import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { resetBudget } from '@/lib/budget/reset';
import { exclusive } from '@/lib/books/exclusive';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    if (body.confirm !== 'delete') throw new BudgetError(400, 'confirm must be "delete"');
    await exclusive(userId, () => resetBudget(userId));
    return Response.json({ ok: true });
  });
}
