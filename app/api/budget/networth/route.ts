import { withBudget } from '@/lib/budget/api';
import { getNetWorth } from '@/lib/budget/networthService';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json(await getNetWorth(userId)));
}
