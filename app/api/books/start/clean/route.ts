import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { startClean } from '@/lib/books/start/service';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { HttpError } from '@/lib/books/bank/service';

/** Body { backupId, confirm }. Refused without a backup of the books as they are now and the typed words. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => ({}));
    try {
      const r = await startClean(userId, b ?? {});
      scheduleBooksReconcile(userId); // books on: orders after go-live post again
      return Response.json(r);
    }
    catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  }, { allowDisabled: true });
}
