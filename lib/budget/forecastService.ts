// The cash forecast: today's balances on the counted accounts, confirmed bills, and an average for the rest.
import { prisma } from '../db';
import { laDay } from '../books/dates.ts';
import { loadOpenOrderShortfalls } from '../books/bank/payouts.ts';
import { booksEnabled } from '../books/service.ts';
import { getBills, recurringRows } from './billsService.ts';
import { buildForecast, businessOwed, dailyVariable } from './forecast.ts';
import { loadSlices } from './load.ts';
import { getPrefs } from './prefs.ts';
import type { ForecastPayload } from './types.ts';

/** Each card's charges, newest first. Business = Books matched it to something that is not personal, or no part of it counts in the budget. */
async function cardCharges(userId: number, accountIds: number[]): Promise<Map<number, { cents: number; business: boolean }[]>> {
  const out = new Map<number, { cents: number; business: boolean }[]>();
  if (!accountIds.length || !(await booksEnabled(userId))) return out;
  const txns = await prisma.bankTransaction.findMany({
    where: { userId, bankAccountId: { in: accountIds }, pending: false, amountCents: { lt: 0 }, matchStatus: { not: 'ignored' } },
    select: { id: true, bankAccountId: true, amountCents: true, links: { select: { kind: true } } }, orderBy: [{ postedDate: 'desc' }, { id: 'desc' }],
  });
  const { slices, categories } = await loadSlices(userId, { history: true, hidden: true });
  const aside = new Set(categories.filter(c => c.kind === 'excluded').map(c => c.id));
  const counts = new Set(slices.filter(s => s.categoryId == null || !aside.has(s.categoryId)).map(s => s.txnId)); // a part set aside is still on the card
  const setAside = new Set(slices.filter(s => !counts.has(s.txnId)).map(s => s.txnId));
  for (const t of txns) {
    const kinds = t.links.map(l => l.kind);
    if (kinds.includes('reversal_pair')) continue; // charged and given back, so nothing is owed for it
    const business = setAside.has(t.id) || (kinds.length > 0 && !kinds.includes('personal'));
    if (!out.has(t.bankAccountId)) out.set(t.bankAccountId, []);
    out.get(t.bankAccountId)!.push({ cents: -t.amountCents, business });
  }
  return out;
}

export async function getForecast(userId: number, days: 30 | 60, today = laDay(new Date())): Promise<ForecastPayload> {
  const prefs = await getPrefs(userId);
  const rows = (await prisma.bankAccount.findMany({ where: { userId, hidden: false, closedOn: null, kind: { in: ['bank', 'credit'] } }, select: { id: true, kind: true, balanceCents: true } }))
    .filter(a => !prefs.skipAccounts.includes(a.id));
  const unknown = rows.filter(a => a.balanceCents == null).length;
  const accounts = rows
    .map(a => ({ id: a.id, kind: a.kind, cents: (a.balanceCents ?? 0) * (prefs.flipAccounts.includes(a.id) ? -1 : 1) }));
  const startCents = accounts.filter(a => a.kind === 'bank').reduce((s, a) => s + a.cents, 0);
  const cards = accounts.filter(a => a.kind === 'credit' && a.cents < 0);
  const open = await cardCharges(userId, cards.map(c => c.id));
  const cardsBusinessCents = cards.reduce((s, a) => s + businessOwed(-a.cents, open.get(a.id) ?? []), 0);
  const cardsOwedCents = cards.reduce((s, a) => s - a.cents, 0) - cardsBusinessCents;

  const { bills } = await getBills(userId, today);
  const variable = dailyVariable({ rows: await recurringRows(userId), billKeys: new Set(bills.map(b => b.key)), manualOutDollars: new Set(bills.filter(b => b.status === 'manual' && b.amountCents < 0).map(b => Math.round(-b.amountCents / 100))), today });
  const f = buildForecast({ today, days, startCents, cardsOwedCents, includeCards: prefs.forecastCards, bills, dailyVariableCents: variable.dailyCents, includeVariable: prefs.forecastVariable });
  const buyersOwedCents = (await booksEnabled(userId)) ? [...(await loadOpenOrderShortfalls(userId)).values()].reduce((s, c) => s + c, 0) : null;
  return {
    today, days: f.days, startCents, cardsOwedCents, cardsBusinessCents, cardsIncluded: prefs.forecastCards, dailyVariableCents: variable.dailyCents, variableIncluded: prefs.forecastVariable,
    lowest: f.lowest, firstBelowZero: f.firstBelowZero, billsDue: f.billsDue, buyersOwedCents,
    notes: [...(bills.some(b => b.status === 'suggested' && b.amountCents > 0) ? ['Pay you have not confirmed in Bills is not counted.'] : []), ...(unknown ? [`${unknown} ${unknown === 1 ? 'account has' : 'accounts have'} no balance yet and ${unknown === 1 ? 'is' : 'are'} counted as 0.`] : []), 'Card payments are shown as one amount on day 1: card due dates are not known.', 'Buyer money has no known pay date.', ...(variable.note ? [variable.note] : [])],
  };
}
