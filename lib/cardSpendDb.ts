// Each card's spending this year and whether it passed the yearly limit set for it in Buy Today's settings.
import { prisma } from './db.ts';
import { laDay } from './books/dates.ts';
import { saysCardCreditPayment } from './books/bank/cardPayments.ts';
import { BUY_TODAY_KEY, parsePrefs } from './buyToday/prefs.ts';
import { overSince, spendDay, spendPeriodStart, stillDue } from './cardSpend.ts';

type Card = { id: number; spendYearType: string; spendYearResetMMDD: string | null };
export type CardSpend = { dollars: number; limit: { amount: number; rateAfter: number } | null; overSince: string | null };

/**
 * From the card's own bank feed when it reaches back to the start of the year: every purchase, less refunds, without
 * payments to the card. Orders that are still to be charged are added. Without such a feed: the orders alone.
 * shortcut: interest and fees count as spending, leave them out if a card ever carries a balance.
 */
export async function cardSpends(userId: number, cards: readonly Card[], now = new Date()): Promise<Map<number, CardSpend>> {
  const today = laDay(now), ids = cards.map(c => c.id);
  const starts = new Map(cards.map(c => [c.id, spendPeriodStart(c, today)]));
  const oldest = [...starts.values()].reduce((a, b) => (a < b ? a : b), today);
  // An order can be charged well after it was placed, so look a year further back than the oldest period.
  const from = new Date(`${oldest}T00:00:00Z`);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  const [orders, charges, accounts, rows, saved] = await Promise.all([
    prisma.order.findMany({
      where: { cardId: { in: ids }, orderDate: { gte: from }, lost: false, cancelled: false },
      select: { id: true, cardId: true, cost: true, shippingCost: true, insuranceCost: true, orderDate: true, shippedAt: true, trackingNumbers: true, expectedDeliveryEnd: true },
    }),
    prisma.bankMatch.findMany({ where: { userId, kind: 'order_charge' }, select: { refId: true, txn: { select: { postedDate: true, transactedDate: true } } } }),
    prisma.bankAccount.findMany({ where: { userId, hidden: false, creditCardId: { in: ids } }, select: { creditCardId: true, transactions: { orderBy: { postedDate: 'asc' }, take: 1, select: { postedDate: true } } } }),
    prisma.bankTransaction.findMany({
      where: { userId, account: { hidden: false, creditCardId: { in: ids } }, postedDate: { gte: oldest }, links: { none: { OR: [{ kind: { in: ['transfer', 'card_payment'] } }, { kind: 'ignore', note: 'duplicate' }] } } },
      select: { postedDate: true, transactedDate: true, amountCents: true, description: true, account: { select: { creditCardId: true } } },
    }),
    prisma.setting.findFirst({ where: { userId, key: BUY_TODAY_KEY }, select: { value: true } }),
  ]);
  const chargedOn = new Map<number, string>();
  for (const { refId, txn } of charges) {
    const day = txn.transactedDate ?? txn.postedDate;
    if (day < (chargedOn.get(refId) ?? '9999')) chargedOn.set(refId, day);
  }
  const prefs = parsePrefs(saved?.value ?? null).cards;
  return new Map(cards.map(c => {
    const start = starts.get(c.id)!;
    const fed = accounts.some(a => a.creditCardId === c.id && a.transactions[0]?.postedDate <= start);
    const entries = orders.flatMap(o => {
      if (o.cardId !== c.id || (fed && (chargedOn.has(o.id) || !stillDue(o, today)))) return [];
      return [{ day: fed ? laDay(o.orderDate) : spendDay(o, chargedOn.get(o.id), today), cents: Math.round(((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0)) * 100) }];
    }).filter(e => fed || e.day >= start);
    if (fed) for (const t of rows) {
      const day = t.transactedDate ?? t.postedDate;
      if (t.account.creditCardId !== c.id || day < start || (t.amountCents > 0 && saysCardCreditPayment(t.description))) continue;
      entries.push({ day, cents: -t.amountCents });
    }
    const cap = prefs[c.id]?.caps?.find(x => x.period === 'year' && !x.store);
    return [c.id, {
      dollars: entries.reduce((a, e) => a + e.cents, 0) / 100,
      limit: cap ? { amount: cap.amount, rateAfter: cap.rateAfter } : null,
      overSince: cap ? overSince(entries, cap.amount * 100) : null,
    }];
  }));
}

/** Cards that passed their yearly limit in the last week, for the daily email. */
export async function cardsNewlyOver(userId: number, now = new Date()): Promise<number | undefined> {
  try {
    const cards = await prisma.creditCard.findMany({ where: { userId, retiredAt: null }, select: { id: true, spendYearType: true, spendYearResetMMDD: true } });
    const weekAgo = laDay(new Date(now.getTime() - 7 * 86_400_000));
    return [...(await cardSpends(userId, cards, now)).values()].filter(s => s.overSince && s.overSince >= weekAgo).length;
  } catch { return undefined; }
}
