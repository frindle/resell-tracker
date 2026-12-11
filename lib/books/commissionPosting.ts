// DB glue: post the `commission:<id>` entries. A commission nothing wants any more (deleted, or its order deleted) is reversed.
import { prisma } from '../db';
import type { BooksStore } from './types.ts';
import { applyDesired, type ReconcileResult } from './reconcile.ts';
import { desiredCommissionEntries } from './commission.ts';

export async function reconcileCommissions(store: BooksStore, userId: number, goLive: string, now: Date): Promise<ReconcileResult> {
  const rows = await prisma.orderCommission.findMany({ where: { userId }, select: { id: true, orderId: true, amountCents: true, payee: true, date: true } });
  return applyDesired(store, userId, desiredCommissionEntries(rows, goLive), { prefix: 'commission:' }, now);
}
