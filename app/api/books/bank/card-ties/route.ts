import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { prisma } from '@/lib/db';
import { effectiveTies, type TieOverrides } from '@/lib/books/cardTies';
import { loadLearned, loadOverrides, saveOverrides } from '@/lib/books/cardTiesLoad';

export const dynamic = 'force-dynamic';

/** Cards that are also paid by a bank account: learned from confirmed links, less removed, plus those added by hand. */
export async function GET() {
  return withBooks(async userId => {
    const [{ learned, ownCardIds }, o] = await Promise.all([loadLearned(userId), loadOverrides(userId)]);
    return Response.json({ ties: effectiveTies(learned, o, ownCardIds), removed: o.remove.filter(c => learned.some(t => t.cardId === c)) });
  });
}

/** `{ action: 'remove' | 'restore' | 'add' | 'unadd', cardId, accountId? }`. Removing hides a learned tie; add makes one by hand. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => null) as { action?: unknown; cardId?: unknown; accountId?: unknown } | null;
    const cardId = Number(b?.cardId), accountId = Number(b?.accountId);
    if (!Number.isInteger(cardId) || !['remove', 'restore', 'add', 'unadd'].includes(String(b?.action))) return Response.json({ error: 'need action and cardId' }, { status: 400 });
    const o: TieOverrides = await loadOverrides(userId);
    if (b?.action === 'add') {
      if (!Number.isInteger(accountId)) return Response.json({ error: 'accountId required' }, { status: 400 });
      const [card, acct, own] = await Promise.all([
        prisma.creditCard.findFirst({ where: { id: cardId, userId }, select: { id: true } }),
        prisma.bankAccount.findFirst({ where: { id: accountId, userId }, select: { id: true } }),
        prisma.bankAccount.findFirst({ where: { userId, creditCardId: cardId }, select: { id: true } }),
      ]);
      if (!card || !acct) return Response.json({ error: 'card or account not found' }, { status: 404 });
      if (own) return Response.json({ error: 'that card has a bank account of its own' }, { status: 409 });
      o.add = [...o.add.filter(a => a.cardId !== cardId), { cardId, accountId }];
      o.remove = o.remove.filter(c => c !== cardId);
    } else if (b?.action === 'unadd') o.add = o.add.filter(a => a.cardId !== cardId);
    else if (b?.action === 'remove') { o.add = o.add.filter(a => a.cardId !== cardId); if (!o.remove.includes(cardId)) o.remove.push(cardId); }
    else o.remove = o.remove.filter(c => c !== cardId);
    await saveOverrides(userId, o);
    return Response.json({ ok: true });
  });
}
