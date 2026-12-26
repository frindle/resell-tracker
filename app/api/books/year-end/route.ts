import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { HttpError } from '@/lib/books/bank/service';
import { exportSnapshot, listSnapshots, readSnapshot, takeSnapshot } from '@/lib/books/yearEnd/service';
import { laDay } from '@/lib/books/dates';

// Works with the books off too: the snapshot reads orders and bank rows, never the ledger.
const opts = { allowDisabled: true };
const refuse = (e: unknown) => { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; };

/** The list; ?id= one snapshot with what was added by hand; ?id=&format=csv the same as a file. */
export async function GET(req: NextRequest) {
  return withBooks(async userId => {
    const q = req.nextUrl.searchParams;
    if (!q.has('id')) return Response.json({ today: laDay(new Date()), snapshots: await listSnapshots(userId) });
    const id = Number(q.get('id'));
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: 'id must be a whole number' }, { status: 400 });
    try {
      if (q.get('format') !== 'csv') return Response.json(await readSnapshot(userId, id));
      const f = await exportSnapshot(userId, id);
      return new Response(f.body, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${f.name}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } });
    } catch (e) { return refuse(e); }
  }, opts);
}

/** Take a snapshot now. Body { asOf? }: today by default, or one of the last 10 days. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => ({}));
    try { return Response.json(await takeSnapshot(userId, { asOf: typeof b?.asOf === 'string' && b.asOf ? b.asOf : undefined }), { status: 201 }); } catch (e) { return refuse(e); }
  }, opts);
}
