// A category chosen in the budget is written to Books too, so a charge is placed once. Books takes the user's lock itself and
// the lock is not reentrant, so every Books step here runs after the budget's own.
import { prisma } from '../db';
import { applyMatchAction, HttpError, markPersonal } from '../books/bank/service.ts';
import { exclusive } from '../books/exclusive.ts';
import { booksEnabled } from '../books/service.ts';
import { BudgetError } from './api.ts';
import { assignTxns, undoAssign } from './assign.ts';
import { categoryOfBooks } from './load.ts';
import type { AssignResult, BooksPlaced, UndoToken } from './types.ts';

const isPersonal = (l: { kind: string; refId: number }[]) => l.length === 1 && l[0].kind === 'personal';

/**
 * Spending and income: a charge Books has not placed becomes Personal there. AI payments: money in becomes a Darkbloom payout.
 * AI purchases: Books needs a receipt (or the order), so one charge is handed back to ask for it, and the label stands either way.
 * Other not-counted categories are labels only: Books still needs the order, partner or transfer behind the charge.
 */
export async function assignAndPlace(userId: number, body: Parameters<typeof assignTxns>[1]): Promise<Omit<AssignResult, 'open'> & { books: BooksPlaced }> {
  const { open, ...r } = await exclusive(userId, () => assignTxns(userId, body));
  const books: BooksPlaced = { personal: 0, payouts: 0, ask: null, note: null };
  const done = { ...r, books };
  if (!(await booksEnabled(userId)) || !r.changed) return done;

  const chosen = body.parts ? body.parts.map(p => p.categoryId) : body.categoryId == null ? [] : [body.categoryId];
  const cats = await prisma.budgetCategory.findMany({ where: { userId, id: { in: chosen } } });
  const undo: NonNullable<UndoToken['books']> = [];
  if (cats.length && cats.every(c => c.kind !== 'excluded')) {
    if (open.length) { await markPersonal(userId, open); books.personal = open.length; undo.push(...open.map(id => ({ id, was: 'open' as const }))); }
  } else if (chosen.length === 1 && !body.parts) {
    const changed = new Set(r.undo.entries.map(e => e.txnId));
    const rows = await prisma.bankTransaction.findMany({ where: { userId, id: { in: (body.txnIds ?? []).filter(id => changed.has(id)) } }, select: { id: true, amountCents: true, postedDate: true, links: { select: { kind: true, refId: true } } } });
    if (chosen[0] === (await categoryOfBooks(userId, 'darkbloom'))) {
      for (const t of rows.filter(t => t.amountCents > 0)) {
        try { await applyMatchAction(userId, t.id, { action: 'darkbloom' }); books.payouts++; undo.push({ id: t.id, was: isPersonal(t.links) ? 'personal' : 'open' }); }
        catch (e) { if (!(e instanceof HttpError)) throw e; books.note = `Books did not take it: ${e.message}.`; }
      }
    } else if (chosen[0] === (await categoryOfBooks(userId, 'darkbloom_cost'))) {
      const out = rows.filter(t => t.amountCents < 0);
      if (out.length > 1) books.note = 'Books needs a receipt for each AI purchase, so choose the category again one charge at a time.';
      else if (out.length) books.ask = { txnId: out[0].id, postedDate: out[0].postedDate, amountCents: out[0].amountCents, orderId: out[0].links.find(l => l.kind === 'personal' && l.refId > 0)?.refId ?? null, personal: isPersonal(out[0].links) };
    }
  }
  if (!books.note && !books.ask && open.some(id => !undo.some(u => u.id === id)) && chosen.length) books.note = 'Books still needs its match.';
  return { ...done, undo: { ...r.undo, books: undo } };
}

export async function undoAssignAndPlace(userId: number, token: UndoToken) {
  const r = await exclusive(userId, () => undoAssign(userId, token));
  for (const b of Array.isArray(token.books) ? token.books : []) {
    // Only the mark the budget made is taken back, never one Books changed since.
    const links = await prisma.bankMatch.findMany({ where: { userId, txnId: Number(b?.id) || 0 }, select: { kind: true, refId: true } });
    if (links.length !== 1 || links[0].refId !== 0 || !['personal', 'darkbloom'].includes(links[0].kind)) continue;
    try { await applyMatchAction(userId, b.id, { action: 'reset' }); }
    catch (e) { if (e instanceof HttpError) throw new BudgetError(e.status, e.message); throw e; }
    if (b.was === 'personal') await markPersonal(userId, [b.id]);
  }
  return r;
}
