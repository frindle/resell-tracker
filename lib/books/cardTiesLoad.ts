// Database side of the learned card-to-account ties (pure part: cardTies.ts).
import { prisma, getSetting, upsertSetting } from '../db';
import { learnTies, effectiveTies, parseOverrides, linkCardOk, TIES_SETTING, type Tie, type TieOverrides, type TieView } from './cardTies.ts';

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
  const orders = await prisma.order.findMany({ where: { userId, id: { in: [...new Set(rows.map(r => r.refId))] }, cardId: { not: null }, card: { retiredAt: null } }, select: { id: true, cardId: true } });
  const cardOf = new Map(orders.map(o => [o.id, o.cardId!]));
  const links = rows.filter(r => cardOf.has(r.refId)).map(r => ({ cardId: cardOf.get(r.refId)!, accountId: r.txn.bankAccountId, txnId: r.txnId, refId: r.refId }));
  return { learned: learnTies(links, ownCardIds), ownCardIds };
}

/** The ties the matchers use. */
export async function loadTies(userId: number): Promise<Tie[]> {
  const [{ learned, ownCardIds }, o] = await Promise.all([loadLearned(userId), loadOverrides(userId)]);
  return effectiveTies(learned, o, ownCardIds);
}

/** The card-ties route's view: the ties in force and the removed learned ones, each with the account it was learned on. */
export async function loadTieView(userId: number): Promise<TieView> {
  const [{ learned, ownCardIds }, o] = await Promise.all([loadLearned(userId), loadOverrides(userId)]);
  return { ties: effectiveTies(learned, o, ownCardIds), removed: learned.filter(t => o.remove.includes(t.cardId)).map(t => ({ cardId: t.cardId, accountId: t.accountId })) };
}

/** The manual link guard for one order on one bank account: loads the account's last 4, the ties and the order card's last-4 set. */
export async function orderCardOkForAccount(userId: number, accountId: number, orderCardId: number | null): Promise<boolean> {
  const [acct, card, ties] = await Promise.all([
    prisma.bankAccount.findFirst({ where: { id: accountId, userId }, select: { id: true, creditCardId: true, last4: true } }),
    orderCardId == null ? null : prisma.creditCard.findFirst({ where: { id: orderCardId, userId }, select: { last4: true, lastFours: { select: { last4: true } } } }),
    loadTies(userId),
  ]);
  if (!acct) return false;
  const fours = new Set<string>([...(card?.last4 ? [card.last4] : []), ...(card?.lastFours.map(l => l.last4) ?? [])]);
  return linkCardOk(acct, orderCardId, ties, fours);
}
