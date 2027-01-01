import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { editTxns } from '@/lib/budget/editTxns';
import { listTxns } from '@/lib/budget/monthService';
import { monthParam } from '@/lib/budget/validate';
import { exclusive } from '@/lib/books/exclusive';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const p = req.nextUrl.searchParams;
    const id = p.get('categoryId');
    if (id != null && !/^\d+$/.test(id)) throw new BudgetError(400, 'categoryId must be a number');
    const key = p.get('key');
    return Response.json({ rows: await listTxns(userId, { month: key && !p.has('month') ? undefined : monthParam(p.get('month')), categoryId: id == null ? undefined : Number(id), uncategorised: p.get('uncategorised') === '1', key: key || undefined, hidden: p.get('hidden') === '1' }) });
  });
}

/** Body { txnIds, reviewed?, hidden?, name?, note?, date?, half?, halfStore?, shared?, covered? }; everything but reviewed and hidden takes one charge. */
export async function PATCH(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => editTxns(userId, body)));
  });
}
