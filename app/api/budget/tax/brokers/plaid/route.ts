import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { addPlaidLogin, plaidLinkToken, syncBrokers } from '@/lib/budget/taxBrokers';
import { taxView } from '@/lib/budget/taxService';

export const dynamic = 'force-dynamic';

/** Starts a sign-in window: answers { linkToken }. Body { login } repairs that login instead of adding one. */
export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    return Response.json({ linkToken: await plaidLinkToken(userId, typeof b.login === 'string' ? b.login : undefined) });
  });
}

/** After the window closes: { publicToken, name } adds that login; an empty body means one was repaired. Answers with the whole tax view. */
export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    if (b.publicToken == null) await syncBrokers(userId, 'plaid');
    else if (typeof b.publicToken !== 'string' || !b.publicToken) throw new BudgetError(400, 'bad request');
    else await addPlaidLogin(userId, b.publicToken, (typeof b.name === 'string' && b.name.trim().slice(0, 60)) || 'Brokerage');
    return Response.json(await taxView(userId));
  });
}
