import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { saveTaxInput, taxView } from '@/lib/budget/taxService';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json(await taxView(userId)));
}

/** Body: the whole form (TaxInput in lib/budget/tax.ts), amounts in cents. Answers with the new estimate. */
export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    await saveTaxInput(userId, await req.json().catch(() => null));
    return Response.json(await taxView(userId));
  });
}
