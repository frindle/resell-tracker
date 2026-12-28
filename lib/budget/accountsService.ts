// Which accounts count and which have their sign flipped: stored in prefs only, BankAccount is never written.
import { prisma } from '../db';
import { BudgetError } from './api.ts';
import { getPrefs, setPrefs } from './prefs.ts';
import type { AccountRow } from './types.ts';

const SELECT = { id: true, name: true, kind: true, hidden: true, closedOn: true, balanceCents: true, balanceDate: true } as const;
type Acct = { id: number; name: string; kind: string; hidden: boolean; closedOn: string | null; balanceCents: number | null; balanceDate: string | null };

const rowOf = (a: Acct, skipIds: number[], flipIds: number[]): AccountRow => ({
  ...a, skip: skipIds.includes(a.id), flip: flipIds.includes(a.id), suspectSign: a.kind === 'credit' && (a.balanceCents ?? 0) > 0 && !flipIds.includes(a.id),
});

export async function listAccounts(userId: number): Promise<AccountRow[]> {
  const p = await getPrefs(userId);
  return (await prisma.bankAccount.findMany({ where: { userId }, select: SELECT, orderBy: { id: 'asc' } })).map(a => rowOf(a, p.skipAccounts, p.flipAccounts));
}

export async function patchAccount(userId: number, accountId: number, p: { skip?: boolean; flip?: boolean }): Promise<AccountRow> {
  const a = Number.isInteger(accountId) ? await prisma.bankAccount.findFirst({ where: { id: accountId, userId }, select: SELECT }) : null;
  if (!a) throw new BudgetError(404, 'account not found');
  for (const v of [p.skip, p.flip]) if (v !== undefined && typeof v !== 'boolean') throw new BudgetError(400, 'skip and flip must be on or off');
  const cur = await getPrefs(userId);
  const set = (list: number[], on: boolean | undefined) => (on === undefined ? list : on ? [...new Set([...list, accountId])] : list.filter(x => x !== accountId));
  const next = await setPrefs(userId, { skipAccounts: set(cur.skipAccounts, p.skip), flipAccounts: set(cur.flipAccounts, p.flip) });
  return rowOf(a, next.skipAccounts, next.flipAccounts);
}
