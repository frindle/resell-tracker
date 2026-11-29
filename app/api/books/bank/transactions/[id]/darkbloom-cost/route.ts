import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { prisma } from '@/lib/db';
import { isOwner } from '@/lib/owner';
import { envDeps, listMachines } from '@/lib/darkbloomPurchaseService';
import { findCandidates } from '@/lib/books/bank/darkbloomCostLedger';
import { postDarkbloomCost, HttpError } from '@/lib/books/bank/service';
import { LEDGER_RECEIPT_MAX_BYTES } from '@/lib/darkbloomReceipt';

export const dynamic = 'force-dynamic';

// GET: what the "Darkbloom cost" form needs for this row: whether the ledger is set up, its machines (hardware picker) and
// the ledger entries that could already be this charge (same amount and date, not carried by an order or another row).
// listing 'unavailable': the ledger could not list its entries with this key, so only the ref guards against a double entry.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    const { id } = await params;
    const t = await prisma.bankTransaction.findFirst({ where: { id: Number(id), userId } });
    if (!t) return Response.json({ error: 'not found' }, { status: 404 });
    const d = envDeps();
    const [machines, found] = await Promise.all([listMachines(d), findCandidates(t, d)]);
    return Response.json({
      configured: !!(d.url && d.token), machines, listing: found.listing,
      candidates: found.entries.map(e => ({ id: e.id, date: e.date, amountCents: e.amount_cents, category: e.category ?? null, vendor: e.vendor ?? null, note: e.note ?? null, hasReceipt: !!e.receipt })),
    });
  });
}

// POST multipart: mode=post (category, machineId, description, receipt file, postAnyway) posts the entry and its receipt;
// mode=link (entryId) links the row to an entry the ledger already has and posts nothing.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    if (!(await isOwner(userId))) return Response.json({ error: 'only the tracker owner can do this' }, { status: 403 });
    const { id } = await params;
    const form = await req.formData().catch(() => null);
    if (!form) return Response.json({ error: 'send the form as multipart' }, { status: 400 });
    try {
      if (form.get('mode') === 'link') {
        const entryId = Number(form.get('entryId'));
        if (!Number.isInteger(entryId) || entryId <= 0) return Response.json({ error: 'entryId required' }, { status: 400 });
        return Response.json(await postDarkbloomCost(userId, Number(id), { mode: 'link', entryId }));
      }
      const f = form.get('receipt');
      let receipt: Buffer | null = null;
      if (f instanceof File && f.size > 0) {
        if (f.size > LEDGER_RECEIPT_MAX_BYTES) return Response.json({ error: 'the receipt file is over 10 MB' }, { status: 413 });
        receipt = Buffer.from(await f.arrayBuffer());
      }
      const s = (k: string) => { const v = form.get(k); return typeof v === 'string' ? v : undefined; };
      return Response.json(await postDarkbloomCost(userId, Number(id), {
        mode: 'post', receipt, category: s('category'), machineId: s('machineId'), description: s('description'), postAnyway: s('postAnyway') === '1',
      }));
    } catch (e) {
      if (e instanceof HttpError) return Response.json({ error: e.message, ...((e as { candidates?: unknown }).candidates ? { candidates: (e as { candidates?: unknown }).candidates } : {}) }, { status: e.status });
      throw e;
    }
  });
}
