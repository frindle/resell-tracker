// Route wrapper for /api/budget/*. Mirrors lib/books/api.ts, but never puts an unknown error's text in a response or a log (a Prisma message can quote data).
import { getSessionUserId } from '../auth';
import { budgetAccess } from './access.ts';

export class BudgetError extends Error {
  status: number; // no parameter property: node's type stripping rejects it
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const codeOf = (e: unknown) => String((e as { code?: unknown } | null)?.code ?? 'error');

export async function withBudget(fn: (userId: number) => Promise<Response>, opts: { allowOff?: boolean } = {}): Promise<Response> {
  try {
    const userId = await getSessionUserId();
    if (userId == null) return Response.json({ error: 'sign in required' }, { status: 401 });
    if (!opts.allowOff && !(await budgetAccess(userId))) return Response.json({ error: 'budget is off' }, { status: 404 });
    return await fn(userId);
  } catch (e) {
    if (e instanceof BudgetError) return Response.json({ error: e.message }, { status: e.status });
    console.error('[budget] request failed', codeOf(e));
    return Response.json({ error: 'something went wrong' }, { status: 500 });
  }
}
