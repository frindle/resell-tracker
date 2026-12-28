import { prisma } from '../db';
import { laDay } from '../books/dates.ts';
import { getPrefs } from './prefs.ts';
import { netWorth } from './networth.ts';
import type { NetWorthPayload } from './types.ts';

export async function getNetWorth(userId: number, today = laDay(new Date())): Promise<NetWorthPayload> {
  const accounts = await prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, kind: true, hidden: true, closedOn: true, creditCardId: true } });
  const balances = await prisma.statementBalance.findMany({ where: { bankAccountId: { in: accounts.map(a => a.id) } }, select: { bankAccountId: true, date: true, source: true, balanceCents: true }, orderBy: { date: 'asc' } });
  return netWorth({
    accounts, flips: new Set((await getPrefs(userId)).flipAccounts), today,
    balances: balances.map(b => ({ accountId: b.bankAccountId, date: b.date, source: b.source, balanceCents: b.balanceCents })),
    loans: await prisma.loan.findMany({ where: { userId }, include: { entries: { orderBy: { postedAt: 'asc' } } } }),
  });
}
