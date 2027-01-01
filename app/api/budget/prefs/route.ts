import { NextRequest } from 'next/server';
import { withBudget, BudgetError } from '@/lib/budget/api';
import { getPrefs, setPrefs } from '@/lib/budget/prefs';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json(await getPrefs(userId)));
}

/** Body { alerts?: {over?, near?, unusual?, priceRise?, billShort?}, forecastVariable?, forecastCards?, autoSort?, start? }. skipAccounts and flipAccounts go through /api/budget/accounts, halfStores through /api/budget/txns. */
export async function PUT(req: NextRequest) {
  return withBudget(async userId => {
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new BudgetError(400, 'bad request');
    if (b.alerts !== undefined && (!b.alerts || typeof b.alerts !== 'object' || Array.isArray(b.alerts))) throw new BudgetError(400, 'alerts must be on or off');
    const { alerts, forecastVariable, forecastCards, autoSort, start } = b;
    return Response.json(await setPrefs(userId, { alerts, forecastVariable, forecastCards, autoSort, start }));
  });
}
