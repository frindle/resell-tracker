import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { assignAndPlace } from '@/lib/budget/toBooks';

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await assignAndPlace(userId, body));
  });
}
