import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { undoAssignAndPlace } from '@/lib/budget/toBooks';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await undoAssignAndPlace(userId, body.undo));
  });
}
