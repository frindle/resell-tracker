import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { exclusive } from '@/lib/books/exclusive';
import { deleteRule } from '@/lib/budget/rules';

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBudget(async userId => {
    const { id } = await params;
    if (!/^\d+$/.test(id)) throw new BudgetError(400, 'id must be a number');
    await exclusive(userId, () => deleteRule(userId, Number(id)));
    return Response.json({ ok: true });
  });
}
