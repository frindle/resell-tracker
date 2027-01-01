import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { prisma } from '@/lib/db';
import { isInterestMode } from '@/lib/books/bank/interest';
import { hideRefusal } from '@/lib/books/bank/hide';
import { setAccountClosed, updateAccountAndBusiness, businessRefusal, writeOffClosedBalance, HttpError } from '@/lib/books/bank/service';

/** Body: any of { creditCardId, ledgerAccountId, interestMode (business | personal | ask | null), business (resell | darkbloom | shared; needs a mapped asset ledger account; refused on a card or loan), last4, name, hidden, closedOn } (null clears a link; closedOn is a YYYY-MM-DD day, or null to reopen; a day before the last posted row is refused). writeOff:true settles what a closed account still holds. hidden:true is refused (409) while the account is in the books. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withBooks(async userId => {
    const { id } = await params;
    const a = await prisma.bankAccount.findFirst({ where: { id: Number(id), userId } });
    if (!a) return Response.json({ error: 'not found' }, { status: 404 });
    const body = await req.json().catch(() => ({}));
    const data: { interestMode?: string | null; creditCardId?: number | null; ledgerAccountId?: number | null; last4?: string | null; name?: string; hidden?: boolean; personal?: boolean } = {};
    if ('creditCardId' in body) {
      if (body.creditCardId != null && !(await prisma.creditCard.findFirst({ where: { id: Number(body.creditCardId), userId } }))) return Response.json({ error: 'unknown card' }, { status: 400 });
      data.creditCardId = body.creditCardId == null ? null : Number(body.creditCardId);
    }
    if ('ledgerAccountId' in body) {
      if (body.ledgerAccountId != null && !(await prisma.ledgerAccount.findFirst({ where: { id: Number(body.ledgerAccountId), userId } }))) return Response.json({ error: 'unknown ledger account' }, { status: 400 });
      data.ledgerAccountId = body.ledgerAccountId == null ? null : Number(body.ledgerAccountId);
    }
    if ('last4' in body) {
      if (body.last4 != null && !/^\d{4}$/.test(String(body.last4))) return Response.json({ error: 'last4 must be 4 digits' }, { status: 400 });
      data.last4 = body.last4 == null ? null : String(body.last4);
    }
    if ('interestMode' in body) {
      if (body.interestMode != null && !isInterestMode(body.interestMode)) return Response.json({ error: 'interestMode must be business, personal, ask or null' }, { status: 400 });
      data.interestMode = body.interestMode ?? null;
    }
    if (typeof body.name === 'string' && body.name.trim()) data.name = body.name.trim().slice(0, 120);
    if ('hidden' in body) {
      if (typeof body.hidden !== 'boolean') return Response.json({ error: 'hidden must be true or false' }, { status: 400 });
      data.hidden = body.hidden;
    }
    if ('personal' in body) {
      if (typeof body.personal !== 'boolean') return Response.json({ error: 'personal must be true or false' }, { status: 400 });
      if (body.personal && (data.ledgerAccountId !== undefined ? data.ledgerAccountId : a.ledgerAccountId) == null) return Response.json({ error: 'map this account to a ledger account first' }, { status: 409 });
      data.personal = body.personal;
    }
    // Judged on the account as it would be after this change, so a link set in the same request counts.
    const after = { creditCardId: data.creditCardId !== undefined ? data.creditCardId : a.creditCardId, ledgerAccountId: data.ledgerAccountId !== undefined ? data.ledgerAccountId : a.ledgerAccountId, hidden: data.hidden ?? a.hidden };
    const refusal = hideRefusal(after);
    if (refusal) return Response.json({ error: refusal }, { status: 409 });
    // The business and the mapping it lands on are checked before anything is written; the field writes and the business go in one transaction.
    const business = 'business' in body ? String(body.business) : undefined;
    if (business !== undefined) {
      const r = await businessRefusal(userId, after.ledgerAccountId, business);
      if (r) return Response.json({ error: r.message }, { status: r.status });
    }
    try {
      const closing = 'closedOn' in body ? await setAccountClosed(userId, a.id, body.closedOn == null ? null : String(body.closedOn)) : {};
      if (body.writeOff === true) return Response.json(await writeOffClosedBalance(userId, a.id));
      await updateAccountAndBusiness(userId, a.id, data, business);
      return Response.json({ ...closing, ok: true });
    } catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  });
}
