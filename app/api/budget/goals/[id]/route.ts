import { NextRequest } from 'next/server';
import { exclusive } from '@/lib/books/exclusive';
import { withBudget } from '@/lib/budget/api';
import { deleteGoal, updateGoal } from '@/lib/budget/goalsService';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBudget(async userId => {
    const id = Number((await params).id);
    return Response.json(await exclusive(userId, async () => updateGoal(userId, id, (await req.json().catch(() => null)) ?? {})));
  });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBudget(async userId => {
    const id = Number((await params).id);
    await exclusive(userId, () => deleteGoal(userId, id));
    return Response.json({ ok: true });
  });
}
