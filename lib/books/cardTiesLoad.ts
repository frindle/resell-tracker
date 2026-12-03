// Database side of the learned card-to-account ties (pure part: cardTies.ts).
import { prisma, getSetting, upsertSetting } from '../db';
import { learnTies, effectiveTies, parseOverrides, TIES_SETTING, type Tie, type TieOverrides } from './cardTies.ts';

export async function loadOverrides(userId: number): Promise<TieOverrides> {
  return parseOverrides((await getSetting(userId, TIES_SETTING))?.value);
}

export async function saveOverrides(userId: number, o: TieOverrides): Promise<void> {
  await upsertSetting(userId, TIES_SETTING, JSON.stringify(o));
}

/** Learned ties (before overrides) and the cards that have an account of their own. */
export async function loadLearned(userId: number): Promise<{ learned: Tie[]; ownCardIds: Set<number> }> {
  const [own, rows] = await Promise.all([
    prisma.bankAccount.findMany({ where: { userId, creditCardId: { not: null } }, select: { creditCardId: true } }),
    // matchedBy "user" marks a link the owner made or accepted; auto:<rule> and rule:<id> are not confirmations.
    prisma.bankMatch.findMany({ where: { userId, kind: 'order_charge', matchedBy: 'user' }, select: { refId: true, txnId: true, txn: { select: { bankAccountId: true } } } }),
  ]);
  const ownCardIds = new Set(own.map(a => a.creditCardId!));
  const orders = await prisma.order.findMany({ where: { userId, id: { in: [...new Set(rows.map(r => r.refId))] }, cardId: { not: null } }, select: { id: true, cardId: true } });
  const cardOf = new Map(orders.map(o => [o.id, o.cardId!]));
  const links = rows.filter(r => cardOf.has(r.refId)).map(r => ({ cardId: cardOf.get(r.refId)!, accountId: r.txn.bankAccountId, txnId: r.txnId }));
  return { learned: learnTies(links, ownCardIds), ownCardIds };
}

/** The ties the matchers use. */
export async function loadTies(userId: number): Promise<Tie[]> {
  const [{ learned, ownCardIds }, o] = await Promise.all([loadLearned(userId), loadOverrides(userId)]);
  return effectiveTies(learned, o, ownCardIds);
}
