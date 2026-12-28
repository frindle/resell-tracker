import { NextRequest } from 'next/server';
import { exclusive } from '@/lib/books/exclusive';
import { withBudget } from '@/lib/budget/api';
import { createGoal, listGoals } from '@/lib/budget/goalsService';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json({ goals: await listGoals(userId) }));
}

export async function POST(req: NextRequest) {
  return withBudget(async userId => Response.json(await exclusive(userId, async () => createGoal(userId, (await req.json().catch(() => null)) ?? {})), { status: 201 }));
}
