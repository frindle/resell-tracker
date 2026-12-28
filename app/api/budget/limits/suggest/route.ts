import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { suggestAndApply } from '@/lib/budget/monthService';
import { exclusive } from '@/lib/books/exclusive';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => suggestAndApply(userId, b?.apply === true)));
  });
}
