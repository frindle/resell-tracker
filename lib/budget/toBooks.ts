// A category chosen in the budget is written to Books too, so a charge is placed once. Books takes the user's lock itself and
// the lock is not reentrant, so every Books step here runs after the budget's own.
import { prisma } from '../db';
import { applyMatchAction, HttpError, markPersonal } from '../books/bank/service.ts';
import { exclusive } from '../books/exclusive.ts';
import { booksEnabled } from '../books/service.ts';
import { BudgetError } from './api.ts';
import { assignTxns, undoAssign } from './assign.ts';
import { categoryOfBooks, isMove, isSelling, parseAliases } from './load.ts';
import { fits } from './rows.ts';
import type { AssignResult, BooksPlaced, BooksWas, CatKind, UndoToken } from './types.ts';

const isPersonal = (l: { kind: string; refId: number }[]) => l.length === 1 && l[0].kind === 'personal';

// The matches that can be taken back and made again. Anything else (a payout over several orders, a cost with its receipt) is changed in Books.
const AGAIN: Record<string, { what: string; act: (refId: number) => Parameters<typeof applyMatchAction>[2] }> = {
  transfer: { what: 'a transfer, so its other half is waiting to be sorted', act: partnerId => ({ action: 'transfer', partnerId }) },
  card_payment: { what: 'a card payment', act: cardAccountId => ({ action: 'card_payment', cardAccountId }) },
  order_charge: { what: 'the charge of an order', act: orderId => ({ action: 'link', orderId }) },
  darkbloom: { what: 'a Darkbloom payout', act: () => ({ action: 'darkbloom' }) },
};
const putBack = async (userId: number, id: number, was: BooksWas) => {
  if (was === 'personal') await markPersonal(userId, [id]);
  else if (was !== 'open' && Object.hasOwn(AGAIN, String(was?.kind))) {
    // Books may have found the same match again by itself.
    if (await prisma.bankMatch.findFirst({ where: { userId, txnId: id, kind: was.kind, refId: Number(was.refId) }, select: { id: true } })) return;
    await applyMatchAction(userId, id, AGAIN[was.kind].act(Number(was.refId)));
  }
};

/** One charge Books has as something the new category contradicts: its match is taken back first. Several at once never lose a match. */
async function release(userId: number, body: Parameters<typeof assignTxns>[1]): Promise<{ id: number; was: Exclude<BooksWas, 'open'>; what: string } | null> {
  const id = Number(body.txnIds?.[0]);
  if (body.txnIds?.length !== 1 || body.parts || body.categoryId == null || !Number.isInteger(id)) return null;
  const t = await prisma.bankTransaction.findFirst({ where: { id, userId }, select: { amountCents: true, links: { select: { kind: true, refId: true } } } });
  const c = await prisma.budgetCategory.findFirst({ where: { id: Number(body.categoryId) || 0, userId, archivedAt: null } });
  if (!c || t?.links.length !== 1 || !fits(c.kind as CatKind, t.amountCents)) return null;
  const cat = { kind: c.kind, name: c.name, aliases: parseAliases(c.aliases) }, { kind, refId } = t.links[0];
  const personal = kind === 'personal' && refId === 0 && isSelling(cat);
  if (!personal && (!Object.hasOwn(AGAIN, kind) || c.id === (await categoryOfBooks(userId, 'darkbloom')) && kind === 'darkbloom' || isMove(cat) && kind !== 'order_charge' && kind !== 'darkbloom')) return null;
  if (kind === 'order_charge') {
    if (isSelling(cat)) return null;
    if (c.id === (await categoryOfBooks(userId, 'darkbloom_cost'))) throw new BudgetError(409, 'This charge belongs to an order. Mark the order as an AI purchase, and the budget follows.');
  }
  // Kept out of the automatic matching first, or Books would make the same match again on the spot.
  if (!personal) await prisma.bankTransaction.updateMany({ where: { userId, id: { in: kind === 'transfer' ? [id, refId] : [id] } }, data: { noRule: true } });
  await applyMatchAction(userId, id, { action: 'reset' });
  return { id, was: personal ? 'personal' : { kind, refId }, what: personal ? 'personal' : AGAIN[kind].what };
}

/**
 * Spending and income: a charge Books has not placed becomes Personal there. AI payments: money in becomes a Darkbloom payout.
 * AI purchases: Books needs a receipt (or the order), so one charge is handed back to ask for it, and the label stands either way.
 * Other not-counted categories are labels only: Books still needs the order, partner or transfer behind the charge.
 */
export async function assignAndPlace(userId: number, body: Parameters<typeof assignTxns>[1]): Promise<Omit<AssignResult, 'open'> & { books: BooksPlaced }> {
  let freed: Awaited<ReturnType<typeof release>> = null;
  if (await booksEnabled(userId)) {
    try { freed = await release(userId, body); }
    catch (e) { if (e instanceof HttpError) throw new BudgetError(e.status, e.message); throw e; }
  }
  const { open, ...r } = await exclusive(userId, () => assignTxns(userId, body)).catch(async e => { if (freed) await putBack(userId, freed.id, freed.was); throw e; });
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
  if (freed) {
    const { id, was, what } = freed, mine = undo.find(u => u.id === id);
    if (mine) mine.was = was; else undo.push({ id, was });
    books.note = [`Books no longer has it as ${what}.`, books.note].filter(Boolean).join(' ');
  }
  return { ...done, undo: { ...r.undo, books: undo } };
}

export async function undoAssignAndPlace(userId: number, token: UndoToken) {
  const r = await exclusive(userId, () => undoAssign(userId, token));
  for (const b of Array.isArray(token.books) ? token.books : []) {
    // Only the mark the budget made is taken back, never one Books changed since.
    const links = await prisma.bankMatch.findMany({ where: { userId, txnId: Number(b?.id) || 0 }, select: { kind: true, refId: true } });
    if (links.length > 1 || links.some(l => l.refId !== 0 || !['personal', 'darkbloom'].includes(l.kind))) continue;
    try {
      if (links.length) await applyMatchAction(userId, b.id, { action: 'reset' });
      await putBack(userId, b.id, b.was);
    } catch (e) { if (e instanceof HttpError) throw new BudgetError(e.status, e.message); throw e; }
  }
  return r;
}
