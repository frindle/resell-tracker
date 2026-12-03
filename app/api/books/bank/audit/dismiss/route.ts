import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { isOwner } from '@/lib/owner';
import { dismissFinding } from '@/lib/books/bank/auditLoad';

/** Mark one audit finding reviewed. Body { key }. The server takes the data fingerprint itself; it stays hidden until that data changes. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    if (!(await isOwner(userId))) return Response.json({ error: 'owner only' }, { status: 403 });
    const body = await req.json().catch(() => ({}));
    if (typeof body.key !== 'string' || !body.key) return Response.json({ error: 'key is required' }, { status: 400 });
    if (!(await dismissFinding(userId, body.key))) return Response.json({ error: 'no such open finding' }, { status: 404 });
    return Response.json({ ok: true });
  });
}
