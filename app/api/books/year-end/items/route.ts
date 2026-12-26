import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { HttpError } from '@/lib/books/bank/service';
import { addItem } from '@/lib/books/yearEnd/service';

/** Body { snapshotId, key, label, amountCents, date, note? }: a figure the app could not read. Added next to the record, never into it. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => ({}));
    try { return Response.json(await addItem(userId, Number(b?.snapshotId), b ?? {}), { status: 201 }); }
    catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  }, { allowDisabled: true });
}
