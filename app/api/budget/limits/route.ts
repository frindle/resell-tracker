import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getLimits, putLimits } from '@/lib/budget/monthService';
import { cents, monthParam } from '@/lib/budget/validate';
import { exclusive } from '@/lib/books/exclusive';
import type { LimitPutIn } from '@/lib/budget/types';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => Response.json({ limits: await getLimits(userId, monthParam(req.nextUrl.searchParams.get('month'))) }));
}

/** One limit, or `{ changes: [...] }` for several that are saved together or not at all. */
export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    const b = ((await req.json().catch(() => null)) ?? {}) as Partial<LimitPutIn> & { changes?: unknown };
    const list = (b.changes === undefined ? [b] : b.changes) as Partial<LimitPutIn>[];
    if (!Array.isArray(list) || !list.length || list.length > 50) throw new BudgetError(400, 'changes must be a list of 1 to 50 limits');
    const changes = list.map(c => {
      if (!Number.isInteger(c?.categoryId)) throw new BudgetError(400, 'categoryId is required');
      return { categoryId: c.categoryId!, month: c.month === '' ? '' : String(c.month).endsWith('+') ? `${monthParam(String(c.month).slice(0, -1))}+` : monthParam(c.month), limitCents: c.limitCents == null ? null : cents(c.limitCents, 'limitCents', { min: 0 }) };
    });
    if (new Set(changes.map(c => `${c.categoryId}|${c.month}`)).size !== changes.length) throw new BudgetError(400, 'the same limit is listed twice');
    await exclusive(userId, () => putLimits(userId, changes));
    return Response.json({ ok: true });
  });
}
