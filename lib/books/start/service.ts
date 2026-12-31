// "Ready to start for real?" and "start clean" for a user who tried the books out with made-up figures.
//
// What a trial leaves behind, and what each piece would do to the real books:
//   opening input / entry   prefills the opening screen; its stock values decide each older order's cost of goods
//   live entries            the reconciler keeps a cost that already posted before go-live, never reverses a Darkbloom month
//                           before go-live, and reverses an unwanted entry dated TODAY: a trial entry from 2026 that is first
//                           dropped in January 2027 puts its reversal into the 2027 profit
//   event stamps            reused for ever (stamps.ts says which are not real dates)
//   go-live, locks, Darkbloom months
//
// Start clean follows the journal's append-only rule: every live entry is reversed ON ITS OWN DATE, then anything still open on a
// day (an earlier reversal that landed on another day) is cancelled on that day. So each account is zero on every single day, which is
// checked before the change is saved. Orders, bank rows, receipts, cards, costs and commissions are not touched.
import { createHash } from 'node:crypto';
import { prisma } from '../../db';
import { exclusive } from '../exclusive.ts';
import { dayBefore, laDay } from '../dates.ts';
import { PrismaStore } from '../prismaStore.ts';
import { DEFAULT_GO_LIVE, booksEnabled, getGoLive, loadOrders, readOpeningInput } from '../service.ts';
import { postEntry, reverseEntry } from '../ledger.ts';
import { type StampKind, classifyStamp, trusted } from '../stamps.ts';
import { loadGoLives, loadStamps } from '../eventEvidence.ts';
import { HttpError } from '../bank/service.ts';
import { bankPostingEnabled } from '../bank/posting.ts';
import { labeller } from '../bank/accountLabel.ts';
import type { LedgerLineRow } from '../types.ts';
import { loadMarks, type Mark, type MarkKind } from './marks.ts';
import { residueByDay } from './residue.ts';
import { confirmedOpening, CONFIRM_KEY, TIEOUT_KEY } from './confirm.ts';

export const CONFIRM_TEXT = 'START CLEAN';
const INPUT_KEY = 'accounting.openingInput', GOLIVE_KEY = 'accounting.goLive';

type StampClass = { orderId: number; event: string; date: string; kind: StampKind };

async function classifiedStamps(userId: number, now: Date): Promise<StampClass[]> {
  const [orders, goLives] = await Promise.all([loadOrders(userId), loadGoLives(userId)]);
  const stamps = await loadStamps(orders.map(o => o.id));
  return orders.flatMap(o => (stamps.get(o.id) ?? []).map(s => ({ orderId: o.id, event: s.event, date: s.date, kind: classifyStamp(o, s, { goLives, now }) })));
}

export type SourceRow = { kind: MarkKind; id: number; label: string; detail: string; cents: number | null; date: string | null; mark: Mark | null };

async function sourceRows(userId: number): Promise<SourceRow[]> {
  const [marks, costs, banks, cards, loans, commissions, typed] = await Promise.all([
    loadMarks(userId),
    prisma.costEntry.findMany({ where: { userId, voidedAt: null }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }),
    prisma.bankAccount.findMany({ where: { userId }, orderBy: { id: 'asc' }, include: { _count: { select: { transactions: true } } } }),
    prisma.creditCard.findMany({ where: { userId }, orderBy: { id: 'asc' }, include: { _count: { select: { orders: true } } } }),
    prisma.loan.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.orderCommission.findMany({ where: { userId }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }),
    prisma.statementBalance.findMany({ where: { source: 'manual', account: { userId } }, include: { account: true }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }),
  ]);
  const label = labeller(cards);
  const row = (kind: MarkKind, id: number, l: string, detail: string, c: number | null, date: string | null): SourceRow => ({ kind, id, label: l, detail, cents: c, date, mark: marks.of(kind, id) });
  return [
    ...costs.map(c => row('cost', c.id, c.vendor ?? c.category, [c.category, c.purpose].filter(Boolean).join(', '), c.amountCents, c.date)),
    ...banks.map(b => row('bank', b.id, label(b), `${b.provider === 'simplefin' ? 'bank feed' : 'file import'}, ${b._count.transactions} rows`, b.balanceCents, b.balanceDate)),
    ...cards.map(c => row('card', c.id, c.last4 ? `${c.name} (${c.last4})` : c.name, `${c._count.orders} orders`, null, null)),
    ...loans.map(l => row('loan', l.id, l.name, l.kind, l.principalCents || null, null)),
    ...commissions.map(c => row('commission', c.id, c.payee, `order #${c.orderId}`, c.amountCents, c.date)),
    ...typed.map(b => row('balance', b.id, label(b.account), 'balance typed by hand', b.balanceCents, b.date)),
  ];
}

export type EntryLine = { id: number; date: string; memo: string; source: string; sourceKey: string; lines: { account: string; cents: number }[] };

/** Read only. Everything a trial may have left, and what start clean would do about each part. */
export async function startCheck(userId: number, now = new Date()) {
  const [goLive, input, enabled, live, locks, tally, stamps, sources, confirmed, lines, lastBackup, lastClean] = await Promise.all([
    getGoLive(userId), readOpeningInput(userId), booksEnabled(userId),
    prisma.journalEntry.findMany({ where: { userId, reversedAt: null, source: { not: 'reversal' } }, include: { lines: { include: { account: true } } }, orderBy: [{ date: 'asc' }, { id: 'asc' }] }),
    prisma.periodLock.findMany({ where: { userId }, orderBy: { month: 'asc' } }),
    prisma.darkbloomTally.findMany({ where: { userId }, orderBy: { month: 'asc' }, select: { month: true, postedEntryId: true } }),
    classifiedStamps(userId, now), sourceRows(userId), confirmedOpening(userId),
    new PrismaStore().ledgerLines(userId),
    prisma.booksBackup.findFirst({ where: { userId }, orderBy: { id: 'desc' }, select: { id: true, createdAt: true } }),
    prisma.auditLog.findFirst({ where: { userId, action: 'start_clean' }, orderBy: { id: 'desc' } }),
  ]);
  const hasInput = (await prisma.setting.count({ where: { userId, key: INPUT_KEY } })) > 0;
  const entry = (e: (typeof live)[number]): EntryLine => ({ id: e.id, date: e.date, memo: e.memo, source: e.source, sourceKey: e.sourceKey, lines: e.lines.map(l => ({ account: `${l.account.code} ${l.account.name}`, cents: l.amountCents })) });
  const opening = live.filter(e => e.source === 'opening');
  const early = live.filter(e => e.source !== 'opening' && e.date < DEFAULT_GO_LIVE);
  const count = (k: StampKind) => stamps.filter(s => s.kind === k).length;
  const liveIds = new Set(live.map(e => e.id));
  // Reversed entries whose reversal sits on another day: zero in total, not zero in either year.
  const strays = residueByDay(lines.filter(l => !liveIds.has(l.entryId))).size;
  const problems: string[] = [], notes: string[] = [];
  const say = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  if (goLive !== DEFAULT_GO_LIVE) problems.push(`Go-live is set to ${goLive}, not ${DEFAULT_GO_LIVE}.`);
  if (early.length) problems.push(`${say(early.length, 'live entry', 'live entries')} dated before go-live. The opening balance covers that time, so they would count twice.`);
  if (strays) problems.push(`Reversed entries leave amounts on ${say(strays, 'day')} because the reversal is dated on another day.`);
  const clear = stamps.filter(s => !trusted(s.kind));
  // After a clean start the books stamp again, dated the day before go-live: that is what a first-time user gets, so it is no problem.
  const risky = stamps.filter(s => s.kind === 'placeholder' || s.kind === 'not_now' || (s.kind === 'inferred' && s.date !== dayBefore(DEFAULT_GO_LIVE)));
  const savedEarly = opening.some(e => laDay(e.createdAt) < DEFAULT_GO_LIVE);
  if (!confirmed) {
    if (savedEarly) problems.push(`The opening entry was saved before ${DEFAULT_GO_LIVE}. From that moment every older order that sells or pays is dated ${DEFAULT_GO_LIVE}, so it lands in the new year. Save the real opening on or after ${DEFAULT_GO_LIVE}.`);
    if (hasInput) problems.push('Opening figures are saved and nobody has confirmed them as real. The opening screen starts from them.');
    if (opening.length) problems.push(`${say(opening.length, 'opening entry', 'opening entries')} on the ledger, not confirmed as real.`);
    if (risky.length) problems.push(`${say(risky.length, 'order event date')} not backed by a real date. The opening would trust them.`);
    if (locks.length) problems.push(`${say(locks.length, 'locked month')}.`);
    const later = live.length - opening.length - early.length;
    if (later) notes.push(`${say(later, 'entry', 'entries')} dated on or after go-live. They come from your orders, costs and bank rows and post again after a clean start.`);
    if (tally.length) notes.push(`${say(tally.length, 'Darkbloom month')} posted. Months from go-live on post again by themselves.`);
  }
  if (!(await bankPostingEnabled(userId))) notes.push('Bank posting is off, so bank rows do not reach the books. Turn it on under Books, Reconcile once the opening is saved.');
  const unmarked = sources.filter(s => s.mark == null).length;
  return {
    realGoLive: DEFAULT_GO_LIVE, goLive, enabled, confirmed, confirmText: CONFIRM_TEXT,
    ready: problems.length === 0, problems, notes, lastClean: lastClean?.at ?? null,
    openingInput: hasInput ? input : null,
    opening: opening.map(entry),
    early: early.slice(0, 200).map(entry), earlyCount: early.length,
    costsPostedEarly: early.filter(e => e.source === 'cost').map(entry),
    liveCount: live.length, strayDays: strays,
    stamps: { inferred: count('inferred'), placeholder: count('placeholder'), amount: count('amount'), notNow: count('not_now'), real: count('real'), observed: count('observed'), clear: clear.length, risky: risky.length, samples: risky.slice(0, 50) },
    locks: locks.map(l => l.month), tally: tally.map(t => t.month),
    sources, unmarked,
    lastBackup,
  };
}

/** Every books record of the user. The fingerprint covers the records only, so two backups of the same state match. */
async function booksRecords(userId: number) {
  const orderIds = (await prisma.order.findMany({ where: { userId }, select: { id: true }, orderBy: { id: 'asc' } })).map(o => o.id);
  const [accounts, entries, stamps, locks, settings, costs, tally, commissions, marks] = await Promise.all([
    prisma.ledgerAccount.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.journalEntry.findMany({ where: { userId }, include: { lines: { orderBy: { id: 'asc' } } }, orderBy: { id: 'asc' } }),
    loadStamps(orderIds),
    prisma.periodLock.findMany({ where: { userId }, orderBy: { month: 'asc' } }),
    prisma.setting.findMany({ where: { userId, key: { startsWith: 'accounting.' } }, orderBy: { key: 'asc' }, select: { key: true, value: true } }),
    prisma.costEntry.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.darkbloomTally.findMany({ where: { userId }, orderBy: { month: 'asc' } }),
    prisma.orderCommission.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.booksSourceMark.findMany({ where: { userId }, orderBy: { id: 'asc' }, select: { kind: true, refId: true, mark: true } }),
  ]);
  return { accounts, entries, stamps: [...stamps].flatMap(([orderId, rows]) => rows.map(r => ({ orderId, ...r }))), locks, settings, costs, tally, commissions, marks };
}
const printOf = (records: unknown) => createHash('sha256').update(JSON.stringify(records)).digest('hex');

/** Save a backup and hand back the file. Start clean needs one whose records are still what the books hold. */
export function makeBackup(userId: number): Promise<{ id: number; name: string; body: string }> {
  return exclusive(userId, async () => {
    const records = await booksRecords(userId);
    const fingerprint = printOf(records);
    const row = await prisma.booksBackup.create({ data: { userId, fingerprint, payload: JSON.stringify(records) } });
    const body = JSON.stringify({ kind: 'resell-tracker books backup', backupId: row.id, createdAt: row.createdAt, fingerprint, records }, null, 1);
    return { id: row.id, name: `books-backup-${row.id}.json`, body };
  });
}

export type CleanResult = { reversed: number; corrections: number; stampsCleared: number; stampsKept: number; locksCleared: number; tallyCleared: number; proof: { accountsNotZero: number; daysNotZero: number; liveEntries: number } };

/** Clear the trial's books records. All or nothing: the last step checks that every account is zero on every day, or nothing is saved. */
export function startClean(userId: number, b: { backupId?: unknown; confirm?: unknown }, now = new Date()): Promise<CleanResult> {
  return exclusive(userId, async () => {
    if (b.confirm !== CONFIRM_TEXT) throw new HttpError(400, `type ${CONFIRM_TEXT} to confirm`);
    const backup = typeof b.backupId === 'number' ? await prisma.booksBackup.findFirst({ where: { id: b.backupId, userId }, select: { id: true, fingerprint: true } }) : null;
    if (!backup) throw new HttpError(409, 'download a backup first');
    if (await confirmedOpening(userId)) throw new HttpError(409, 'the opening balances are confirmed as real; take the confirmation back before starting clean');
    if (printOf(await booksRecords(userId)) !== backup.fingerprint) throw new HttpError(409, 'the books changed since that backup; download a new one');

    const stamps = await classifiedStamps(userId, now);
    const clear = stamps.filter(s => !trusted(s.kind));
    return prisma.$transaction(async tx => {
      const store = new PrismaStore(tx, true);
      const locks = await tx.periodLock.deleteMany({ where: { userId } }); // first: a lock would move the reversals to another month
      const live = await store.livePosted(userId, '');
      for (const e of live) await reverseEntry(store, userId, e, now, 'start clean');
      let corrections = 0;
      for (const [date, lines] of residueByDay(await store.ledgerLines(userId))) {
        // source 'reversal': the reconciler never picks it up as something it posted.
        await postEntry(store, userId, { date, memo: 'Start clean: cancels what earlier reversals left on this day', source: 'reversal', sourceKey: `startclean:${backup.id}:${date}`, contentHash: `startclean:${backup.id}`, lines });
        corrections++;
      }
      const byOrder = new Map<number, string[]>();
      for (const s of clear) (byOrder.get(s.orderId) ?? byOrder.set(s.orderId, []).get(s.orderId)!).push(s.event);
      for (const [orderId, events] of byOrder) await tx.orderEventDate.deleteMany({ where: { orderId, event: { in: events } } });
      const tally = await tx.darkbloomTally.deleteMany({ where: { userId } });
      await tx.setting.deleteMany({ where: { userId, key: { in: [INPUT_KEY, GOLIVE_KEY, CONFIRM_KEY, TIEOUT_KEY] } } });

      const after = await store.ledgerLines(userId);
      const proof = { accountsNotZero: notZero(after), daysNotZero: residueByDay(after).size, liveEntries: (await store.livePosted(userId, '')).length };
      if (proof.accountsNotZero || proof.daysNotZero || proof.liveEntries) throw new Error('the books did not come out at zero; nothing was changed');
      const r: CleanResult = { reversed: live.length, corrections, stampsCleared: clear.length, stampsKept: stamps.length - clear.length, locksCleared: locks.count, tallyCleared: tally.count, proof };
      await tx.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'start_clean', entity: 'Books', entityId: `backup:${backup.id}`, after: JSON.stringify(r) } });
      return r;
    }, { timeout: 600_000, maxWait: 60_000 });
  });
}

function notZero(lines: readonly LedgerLineRow[]): number {
  const m = new Map<number, number>();
  for (const l of lines) m.set(l.accountId, (m.get(l.accountId) ?? 0) + l.amountCents);
  return [...m.values()].filter(c => c !== 0).length;
}
