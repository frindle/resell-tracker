import { withBudget } from '@/lib/budget/api';
import { listRules } from '@/lib/budget/rules';

export const dynamic = 'force-dynamic';

export async function GET() {
  return withBudget(async userId => Response.json({ rules: await listRules(userId) }));
}
