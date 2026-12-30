import { NextRequest } from 'next/server';
import { withBudget } from '@/lib/budget/api';
import { runImport } from '@/lib/budget/importService';
import { exclusive } from '@/lib/books/exclusive';

/** Body { rows, flip?, kindOverrides?, dryRun, saveRules? }. A dry run only reads; an apply takes the books lock. */
export async function POST(req: NextRequest) {
  return withBudget(async userId => {
    const body = (await req.json().catch(() => null)) ?? {};
    const input = { rows: body.rows, flip: body.flip, kindOverrides: body.kindOverrides, dryRun: body.dryRun !== false, saveRules: body.saveRules === true };
    return Response.json(input.dryRun ? await runImport(userId, input) : await exclusive(userId, () => runImport(userId, input)));
  });
}
