import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getLimits, putLimit } from '@/lib/budget/monthService';
import { cents, monthParam } from '@/lib/budget/validate';
import { exclusive } from '@/lib/books/exclusive';
import type { LimitPutIn } from '@/lib/budget/types';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => Response.json({ limits: await getLimits(userId, monthParam(req.nextUrl.searchParams.get('month'))) }));
}

export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    const b = ((await req.json().catch(() => null)) ?? {}) as Partial<LimitPutIn>;
    if (!Number.isInteger(b.categoryId)) throw new BudgetError(400, 'categoryId is required');
    const month = b.month === '' ? '' : monthParam(b.month);
    const limitCents = b.limitCents == null ? null : cents(b.limitCents, 'limitCents', { min: 0 });
    await exclusive(userId, () => putLimit(userId, b.categoryId!, month, limitCents));
    return Response.json({ ok: true });
  });
}
