// The cash forecast: today's balances on the counted accounts, confirmed bills, and an average for the rest.
import { prisma } from '../db';
import { laDay } from '../books/dates.ts';
import { loadOpenOrderShortfalls } from '../books/bank/payouts.ts';
import { booksEnabled } from '../books/service.ts';
import { getBills, recurringRows } from './billsService.ts';
import { buildForecast, dailyVariable } from './forecast.ts';
import { getPrefs } from './prefs.ts';
import type { ForecastPayload } from './types.ts';

export async function getForecast(userId: number, days: 30 | 60, today = laDay(new Date())): Promise<ForecastPayload> {
  const prefs = await getPrefs(userId);
  const rows = (await prisma.bankAccount.findMany({ where: { userId, hidden: false, closedOn: null, kind: { in: ['bank', 'credit'] } }, select: { id: true, kind: true, balanceCents: true } }))
    .filter(a => !prefs.skipAccounts.includes(a.id));
  const unknown = rows.filter(a => a.balanceCents == null).length;
  const accounts = rows
    .map(a => ({ kind: a.kind, cents: (a.balanceCents ?? 0) * (prefs.flipAccounts.includes(a.id) ? -1 : 1) }));
  const startCents = accounts.filter(a => a.kind === 'bank').reduce((s, a) => s + a.cents, 0);
  const cardsOwedCents = accounts.filter(a => a.kind === 'credit').reduce((s, a) => s + Math.max(0, -a.cents), 0);

  const { bills } = await getBills(userId, today);
  const variable = dailyVariable({ rows: await recurringRows(userId), billKeys: new Set(bills.map(b => b.key)), manualOutDollars: new Set(bills.filter(b => b.status === 'manual' && b.amountCents < 0).map(b => Math.round(-b.amountCents / 100))), today });
  const f = buildForecast({ today, days, startCents, cardsOwedCents, includeCards: prefs.forecastCards, bills, dailyVariableCents: variable.dailyCents, includeVariable: prefs.forecastVariable });
  const buyersOwedCents = (await booksEnabled(userId)) ? [...(await loadOpenOrderShortfalls(userId)).values()].reduce((s, c) => s + c, 0) : null;
  return {
    today, days: f.days, startCents, cardsOwedCents, cardsIncluded: prefs.forecastCards, dailyVariableCents: variable.dailyCents, variableIncluded: prefs.forecastVariable,
    lowest: f.lowest, firstBelowZero: f.firstBelowZero, billsDue: f.billsDue, buyersOwedCents,
    notes: [...(bills.some(b => b.status === 'suggested' && b.amountCents > 0) ? ['Pay you have not confirmed in Bills is not counted.'] : []), ...(unknown ? [`${unknown} ${unknown === 1 ? 'account has' : 'accounts have'} no balance yet and ${unknown === 1 ? 'is' : 'are'} counted as 0.`] : []), 'Card payments are shown as one amount on day 1: card due dates are not known.', 'Buyer money has no known pay date.', ...(variable.note ? [variable.note] : [])],
  };
}
