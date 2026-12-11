import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { updateCommission, deleteCommission } from '@/lib/books/commissionService';
import { HttpError } from '@/lib/books/bank/service';

const opts = { allowDisabled: true };

async function run(params: Promise<{ id: string }>, fn: (userId: number, id: number) => Promise<unknown>, userId: number, status = 200) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) return Response.json({ error: 'bad id' }, { status: 400 });
  try {
    return Response.json(await fn(userId, id), { status });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

/** Body { amountCents?, payee?, date? }. Unpaid commissions only. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    const body = await req.json().catch(() => ({}));
    return run(params, (u, id) => updateCommission(u, id, body ?? {}), userId);
  }, opts);
}

/** Unpaid commissions only. */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => run(params, deleteCommission, userId), opts);
}
