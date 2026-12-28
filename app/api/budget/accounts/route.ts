import { NextRequest } from 'next/server';
import { exclusive } from '@/lib/books/exclusive';
import { withBudget } from '@/lib/budget/api';
import { listAccounts, patchAccount } from '@/lib/budget/accountsService';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json({ accounts: await listAccounts(userId) }));
}

export async function PATCH(req: NextRequest) {
  return withBudget(async userId => {
    const { accountId, skip, flip } = (await req.json().catch(() => null)) ?? {};
    return Response.json(await exclusive(userId, () => patchAccount(userId, accountId, { skip, flip })));
  });
}
