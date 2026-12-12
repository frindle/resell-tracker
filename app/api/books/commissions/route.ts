import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { createCommission, listCommissions } from '@/lib/books/commissionService';
import { HttpError } from '@/lib/books/bank/service';

// Not gated on the books being on: a commission counts against the order's profit either way (it posts to the ledger only when books are on).
const opts = { allowDisabled: true };

/** ?orderId= limits owed/paid to one order; ?year= the payee totals' year (default: this year). */
export async function GET(req: NextRequest) {
  return withBooks(async userId => {
    const q = req.nextUrl.searchParams;
    const orderId = q.get('orderId') != null ? Number(q.get('orderId')) : undefined;
    const year = q.get('year') != null ? Number(q.get('year')) : undefined;
    if ((orderId !== undefined && !Number.isInteger(orderId)) || (year !== undefined && (!Number.isInteger(year) || year < 2000 || year > 2200))) return Response.json({ error: 'orderId and year must be whole numbers' }, { status: 400 });
    return Response.json(await listCommissions(userId, { orderId, year }));
  }, opts);
}

/** Body { orderId, amountCents, payee, date? }. date: the day earned (a real YYYY-MM-DD), default the order's day. No idempotency key: a retried POST makes a second commission (delete the extra while unpaid). */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const body = await req.json().catch(() => ({}));
    try {
      return Response.json(await createCommission(userId, body ?? {}), { status: 201 });
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
      throw e;
    }
  }, opts);
}
