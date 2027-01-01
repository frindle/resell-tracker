// The card lists the pickers read. A retired card stays in the DB for history but is out of every picker, except the one
// an order is still on (so editing that order keeps its card and its cashback).
import { prisma } from './db.ts';

/** The /api/cards list: active cards, plus the retired card `keepId` when an order still sits on it (it carries retiredAt for the label). */
export async function listPickerCards(userId: number | null, keepId?: number | null) {
  return prisma.creditCard.findMany({
    where: { userId: userId ?? null, ...(keepId != null && Number.isInteger(keepId) ? { OR: [{ retiredAt: null }, { id: keepId }] } : { retiredAt: null }) },
    orderBy: { name: 'asc' },
    include: { merchantRates: { orderBy: { merchant: 'asc' } }, rateHistory: { orderBy: { effectiveFrom: 'desc' } }, lastFours: true },
  });
}

/** The closed cards, for the Cards page's own list. */
export async function closedCards(userId: number | null) {
  return prisma.creditCard.findMany({ where: { userId, retiredAt: { not: null } }, select: { id: true, name: true, last4: true, retiredAt: true }, orderBy: { name: 'asc' } });
}

/** The bank page's card picker (and the card-tie picker): active cards only. */
export async function bankPickerCards(userId: number) {
  return prisma.creditCard.findMany({ where: { userId, retiredAt: null }, select: { id: true, name: true, last4: true } });
}
