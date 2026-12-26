import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { confirmOpening, openingTieOut, saveTieInput, unconfirmOpening } from '@/lib/books/start/tieoutService';
import { HttpError } from '@/lib/books/bank/service';

/** Body { action: 'save', actual, counted, extra } | { action: 'confirm', entryId, reason? } | { action: 'unconfirm' }. Posts nothing to the ledger. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = (await req.json().catch(() => null)) ?? {};
    try {
      if (b.action === 'save') await saveTieInput(userId, b);
      else if (b.action === 'confirm') await confirmOpening(userId, b);
      else if (b.action === 'unconfirm') await unconfirmOpening(userId);
      else return Response.json({ error: 'unknown action' }, { status: 400 });
      return Response.json({ tieOut: await openingTieOut(userId) });
    } catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  }, { allowDisabled: true });
}
