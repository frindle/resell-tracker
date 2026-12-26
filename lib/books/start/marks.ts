// The owner's real / made up marks on rows that feed the books. Everything is scoped by userId, and a mark is only taken for a row
// that belongs to the user.
import { prisma } from '../../db';
import { HttpError } from '../bank/service.ts';

export const MARK_KINDS = ['cost', 'bank', 'card', 'loan', 'commission', 'balance'] as const;
export type MarkKind = (typeof MARK_KINDS)[number];
export type Mark = 'real' | 'made_up';
export type Marks = { of: (kind: MarkKind, id: number) => Mark | null; madeUp: (kind: MarkKind) => Set<number> };

export async function loadMarks(userId: number): Promise<Marks> {
  const rows = await prisma.booksSourceMark.findMany({ where: { userId } });
  const by = new Map(rows.map(r => [`${r.kind}:${r.refId}`, r.mark as Mark]));
  return {
    of: (k, id) => by.get(`${k}:${id}`) ?? null,
    madeUp: k => new Set(rows.filter(r => r.kind === k && r.mark === 'made_up').map(r => r.refId)),
  };
}

const owns: Record<MarkKind, (userId: number, id: number) => Promise<number>> = {
  cost: (userId, id) => prisma.costEntry.count({ where: { id, userId } }),
  bank: (userId, id) => prisma.bankAccount.count({ where: { id, userId } }),
  card: (userId, id) => prisma.creditCard.count({ where: { id, userId } }),
  loan: (userId, id) => prisma.loan.count({ where: { id, userId } }),
  commission: (userId, id) => prisma.orderCommission.count({ where: { id, userId } }),
  balance: (userId, id) => prisma.statementBalance.count({ where: { id, source: 'manual', account: { userId } } }),
};

/** mark null removes the mark. */
export async function setMark(userId: number, kind: unknown, refId: unknown, mark: unknown): Promise<void> {
  if (!(MARK_KINDS as readonly unknown[]).includes(kind)) throw new HttpError(400, 'unknown kind');
  if (typeof refId !== 'number' || !Number.isInteger(refId) || refId <= 0) throw new HttpError(400, 'refId must be a whole number');
  if (mark !== null && mark !== 'real' && mark !== 'made_up') throw new HttpError(400, 'mark must be real, made_up or null');
  const k = kind as MarkKind;
  if (!(await owns[k](userId, refId))) throw new HttpError(404, 'not found');
  if (mark === null) await prisma.booksSourceMark.deleteMany({ where: { userId, kind: k, refId } });
  else await prisma.booksSourceMark.upsert({ where: { userId_kind_refId: { userId, kind: k, refId } }, create: { userId, kind: k, refId, mark }, update: { mark } });
}
