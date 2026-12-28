import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { undoAssign } from '@/lib/budget/assign';
import { exclusive } from '@/lib/books/exclusive';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => undoAssign(userId, body.undo)));
  });
}
