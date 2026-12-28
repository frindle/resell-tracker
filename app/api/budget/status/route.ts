import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { budgetAccess, setBudgetEnabled } from '@/lib/budget/access';
import { ensureSeed } from '@/lib/budget/categories';
import { booksEnabled } from '@/lib/books/service';
import { connectionStatus } from '@/lib/books/bank/service';
import { getSetting, prisma } from '@/lib/db';
import type { StatusPayload } from '@/lib/budget/types';

// Plain words only: the stored lastError can quote the provider.
async function status(userId: number): Promise<StatusPayload> {
  const { connection } = await connectionStatus(userId);
  const first = connection?.errors[0]?.help;
  const syncError = first ? `${first.meaning} ${first.action}` : connection?.lastError ? 'The last sync did not finish. Try Sync now; if it keeps failing, paste a new Setup Token.' : null;
  const [access, booksOn, budgetOn, accountCount, seeded] = await Promise.all([
    budgetAccess(userId),
    booksEnabled(userId),
    getSetting(userId, 'budget.enabled').then(s => s?.value === 'true'),
    prisma.bankAccount.count({ where: { userId, hidden: false } }),
    getSetting(userId, 'budget.seeded').then(s => s?.value === 'true'),
  ]);
  return { access, booksOn, budgetOn, connected: !!connection, accountCount, seeded, lastSyncAt: connection?.lastSyncAt?.toISOString() ?? null, syncError };
}

export async function GET() {
  return withBudget(async userId => Response.json(await status(userId)), { allowOff: true });
}

export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    if (typeof body.enabled !== 'boolean') throw new BudgetError(400, 'enabled must be true or false');
    await setBudgetEnabled(userId, body.enabled);
    if (body.enabled) await ensureSeed(userId);
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'budget_enable', entity: 'Setting', entityId: 'budget.enabled', after: JSON.stringify({ on: body.enabled }) } });
    return Response.json(await status(userId));
  }, { allowOff: true });
}
