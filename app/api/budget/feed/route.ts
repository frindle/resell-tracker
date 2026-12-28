import { withBudget } from '@/lib/budget/api';
import { disconnect } from '@/lib/books/bank/service';

export async function DELETE() {
  return withBudget(async userId => { await disconnect(userId); return Response.json({ ok: true }); });
}
