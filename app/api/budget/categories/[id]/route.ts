import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { deleteCategory, updateCategory } from '@/lib/budget/categories';
import { exclusive } from '@/lib/books/exclusive';

const idOf = (id: string) => {
  if (!/^\d+$/.test(id)) throw new BudgetError(400, 'id must be a number');
  return Number(id);
};

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBudget(async userId => {
    const id = idOf((await params).id);
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => updateCategory(userId, id, body)));
  });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBudget(async userId => {
    const id = idOf((await params).id);
    await exclusive(userId, () => deleteCategory(userId, id));
    return Response.json({ ok: true });
  });
}
