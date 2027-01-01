import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { setTaxable, syncBrokers, unlinkBrokers } from '@/lib/budget/taxBrokers';
import { taxView } from '@/lib/budget/taxService';

export const dynamic = 'force-dynamic';

/** Body { clientId, consumerKey } links a SnapTrade Personal key; an empty body reads the linked accounts again. Every answer is the whole tax view. */
export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    const part = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 300) : ''), key = { clientId: part(b.clientId), consumerKey: part(b.consumerKey) };
    if (!key.clientId !== !key.consumerKey) throw new BudgetError(400, 'enter both the client ID and the consumer key');
    await syncBrokers(userId, key.clientId ? key : undefined);
    return Response.json(await taxView(userId));
  });
}

/** Body { id, taxable }: whether one account's sales count. */
export async function PATCH(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    await setTaxable(userId, b.id, b.taxable);
    return Response.json(await taxView(userId));
  });
}

export async function DELETE() {
  return withBudget(async userId => {
    await unlinkBrokers(userId);
    return Response.json(await taxView(userId));
  });
}
