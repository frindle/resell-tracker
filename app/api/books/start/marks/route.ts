import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { setMark } from '@/lib/books/start/marks';
import { HttpError } from '@/lib/books/bank/service';

/** Body { kind, refId, mark: 'real' | 'made_up' | null }. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => ({}));
    try { await setMark(userId, b?.kind, b?.refId, b?.mark); return Response.json({ ok: true }); }
    catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  }, { allowDisabled: true });
}
