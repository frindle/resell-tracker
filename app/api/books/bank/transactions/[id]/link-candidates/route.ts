import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { linkCandidatesFor } from '@/lib/books/bank/linkCandidatesLoad';

export const dynamic = 'force-dynamic';

/** ?q= : what this open row's Link box offers (lib/books/bank/linkCandidates.ts), the best first; none for a linked row. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) return Response.json({ error: 'bad id' }, { status: 400 });
    const candidates = await linkCandidatesFor(userId, id, req.nextUrl.searchParams.get('q') ?? '');
    if (candidates == null) return Response.json({ error: 'transaction not found' }, { status: 404 });
    return Response.json({ candidates });
  });
}
