import { NextRequest } from 'next/server';
import { BudgetError, withBudget } from '@/lib/budget/api';
import { describeMcp, finishMcp, startMcp } from '@/lib/budget/taxBrokers';

export const dynamic = 'force-dynamic';

/** Body { url }: the brokerage's connection address, or {} to sign in again to the one there is. Answers { go }, the brokerage's own sign-in page. */
export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const b = (await req.json().catch(() => null)) ?? {}, origin = req.headers.get('origin');
    if (!origin || (b.url !== undefined && typeof b.url !== 'string')) throw new BudgetError(400, 'enter the connection address');
    return Response.json({ go: await startMcp(userId, b.url?.trim(), `${origin}/api/budget/tax/brokers/mcp`) });
  });
}

/** The brokerage sends the browser back here. */
export async function GET(req: NextRequest) {
  return withBudget(async userId => {
    const q = new URL(req.url).searchParams;
    await finishMcp(userId, q.get('state'), q.get('code'));
    return new Response(null, { status: 303, headers: { Location: '/budget#taxes' } });
  });
}

/** The brokerage's own description of what it can answer. No account data. */
export async function PUT() {
  return withBudget(async userId => Response.json({ offers: await describeMcp(userId) }));
}
