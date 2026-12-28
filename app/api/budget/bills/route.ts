import { NextRequest } from 'next/server';
import { exclusive } from '@/lib/books/exclusive';
import { withBudget } from '@/lib/budget/api';
import { addManualBill, decideBill, deleteManualBill, getBills } from '@/lib/budget/billsService';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => Response.json(await getBills(userId, undefined, req.nextUrl.searchParams.get('dismissed') === '1')));
}

export async function PATCH(req: NextRequest) {
  return withBudget(async userId => {
    const { key, ...b } = (await req.json().catch(() => null)) ?? {};
    await exclusive(userId, () => decideBill(userId, key, b));
    return Response.json({ ok: true });
  });
}

export async function POST(req: NextRequest) {
  return withBudget(async userId => Response.json(await exclusive(userId, async () => addManualBill(userId, (await req.json().catch(() => null)) ?? {})), { status: 201 }));
}

export async function DELETE(req: NextRequest) {
  return withBudget(async userId => {
    await exclusive(userId, () => deleteManualBill(userId, req.nextUrl.searchParams.get('key') ?? ''));
    return Response.json({ ok: true });
  });
}
