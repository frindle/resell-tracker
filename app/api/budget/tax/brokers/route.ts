import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { saveLots, setTaxable, sourceOf, syncBrokers, unlinkBrokers } from '@/lib/budget/taxBrokers';
import { taxView } from '@/lib/budget/taxService';

export const dynamic = 'force-dynamic';

/** Body { source, clientId, consumerKey } stores a key that works; only { source } reads the linked accounts again. Every answer is the whole tax view. */
export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    const part = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 300) : ''), key = { clientId: part(b.clientId), consumerKey: part(b.consumerKey) };
    if (!key.clientId !== !key.consumerKey) throw new BudgetError(400, 'enter both the client ID and the consumer key');
    await syncBrokers(userId, sourceOf(b.source), key.clientId ? key : undefined);
    return Response.json(await taxView(userId));
  });
}

/** Body { source, id, taxable }: whether one account's sales count. */
export async function PATCH(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    await setTaxable(userId, sourceOf(b.source), b.id, b.taxable);
    return Response.json(await taxView(userId));
  });
}

/** Body { source, id, day, rows: [symbol, bought, shares, cost][] }: the tax lots one account held when `day` ended. No rows removes that day's list. */
export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    await saveLots(userId, sourceOf(b.source), b.id, b.day, b.rows);
    return Response.json(await taxView(userId));
  });
}

/** ?source= says which link to remove. */
export async function DELETE(req: NextRequest) {
  return withBudget(async userId => {
    await unlinkBrokers(userId, sourceOf(new URL(req.url).searchParams.get('source') ?? undefined));
    return Response.json(await taxView(userId));
  });
}
