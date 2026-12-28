import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { createCategory, ensureSeed, listCategories } from '@/lib/budget/categories';
import { exclusive } from '@/lib/books/exclusive';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    await ensureSeed(userId);
    return Response.json({ categories: await listCategories(userId, { archived: req.nextUrl.searchParams.get('archived') === '1' }) });
  });
}

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => createCategory(userId, body)), { status: 201 });
  });
}
