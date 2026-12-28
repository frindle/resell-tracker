import { withBudget } from '@/lib/budget/api';
import { undoAutoSort } from '@/lib/budget/assign';
import { exclusive } from '@/lib/books/exclusive';

export async function POST() {
  return withBudget(async userId => Response.json(await exclusive(userId, () => undoAutoSort(userId))));
}
