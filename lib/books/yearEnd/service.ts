// The year-end snapshot, database side. It reads orders, bank rows and balances and writes only its own two tables: no ledger
// entry, no event stamp, no setting. Works with the books on or off. Everything is scoped by userId.
import { createHash } from 'node:crypto';
import { prisma } from '../../db';
import { isOwner } from '../../owner.ts';
import { summarizeLoan } from '../../loans.ts';
import { loadDeliveryVsReceived } from '../../deliveryVsReceivedDb';
import { exclusive } from '../exclusive.ts';
import { loadOrders } from '../service.ts';
import { loadPayoutOrders } from '../bank/payoutOrders.ts';
import { labeller } from '../bank/accountLabel.ts';
import { accountRef, parseCashbackNote } from '../bankPostings.ts';
import { listCommissions } from '../commissionService.ts';
import { isRealDay } from '../commission.ts';
import { cents } from '../money.ts';
import { addDays, dayBefore, laDay } from '../dates.ts';
import { datedEvents } from '../stamps.ts';
import { loadEvidence, loadGoLives, loadStamps } from '../eventEvidence.ts';
import { HttpError } from '../bank/service.ts';
import type { TallyMonth } from '../tally.ts';
import { type Marks, loadMarks } from '../start/marks.ts';
import {
  type BalanceRow, type HandItem, type OrderInfo, type SnapshotInput, type UnreadItem, type YearEndPayload,
  buildSnapshot, dueAsOf, latestItems, openingFigures, snapshotCsv,
} from './snapshot.ts';

/** A balance older than this many days before the snapshot day is flagged. */
const STALE_DAYS = 3;
/** How far back a button press may date a snapshot (a missed December 31 taken in the first days of January). */
const BACKDATE_DAYS = 10;

async function loadBalances(userId: number, asOf: string, now: Date, marks: Marks): Promise<{ balances: BalanceRow[]; unread: UnreadItem[] }> {
  const [accounts, cards, loans] = await Promise.all([
    prisma.bankAccount.findMany({ where: { userId, hidden: false }, include: { balances: { where: { date: { lte: asOf } }, orderBy: [{ date: 'desc' }, { id: 'desc' }] } }, orderBy: { id: 'asc' } }),
    prisma.creditCard.findMany({ where: { userId, retiredAt: null }, select: { id: true, name: true, last4: true }, orderBy: { id: 'asc' } }),
    prisma.loan.findMany({ where: { userId }, include: { entries: true }, orderBy: { id: 'asc' } }),
  ]);
  const label = labeller(cards);
  const balances: BalanceRow[] = [], unread: UnreadItem[] = [];
  const fake = { bank: marks.madeUp('bank'), card: marks.madeUp('card'), loan: marks.madeUp('loan'), balance: marks.madeUp('balance') };
  const left = accounts.filter(a => fake.bank.has(a.id)).length + cards.filter(c => fake.card.has(c.id)).length + loans.filter(l => fake.loan.has(l.id)).length;
  if (left) unread.push({ key: 'madeup', label: `${left} account${left === 1 ? '' : 's'}, card${left === 1 ? '' : 's'} or loan${left === 1 ? '' : 's'} left out`, why: 'You marked them as made up on the Start for real tab.', amount: false });
  const stale = (key: string, name: string, date: string) => { if (date < addDays(asOf, -STALE_DAYS)) unread.push({ key, label: name, why: `The newest balance is from ${date}. Type the balance for ${asOf}.`, amount: true }); };
  for (const a of accounts) {
    if ((a.closedOn && a.closedOn <= asOf) || fake.bank.has(a.id)) continue;
    const key = `bank:${a.id}`, group = a.creditCardId != null || a.kind === 'credit' ? 'card' as const : 'bank' as const;
    // The newest day wins; on the same day a balance typed from a statement beats the feed's.
    const usable = a.balances.filter(b => !fake.balance.has(b.id));
    const same = usable.filter(b => b.date === usable[0].date);
    const st = same.find(b => b.source === 'manual') ?? same[0];
    const b = st ? { cents: st.balanceCents, date: st.date, source: st.source === 'manual' ? 'typed from a statement' : st.source === 'ofx' ? 'bank file' : 'bank feed' }
      : a.balanceCents != null && a.balanceDate && a.balanceDate <= asOf ? { cents: a.balanceCents, date: a.balanceDate, source: 'bank feed' } : null;
    if (!b) { unread.push({ key, label: label(a), why: `No balance on or before ${asOf} is stored for this account.`, amount: true }); continue; }
    balances.push({ key, group, name: label(a), ...b });
    stale(key, label(a), b.date);
  }
  const fed = new Set(accounts.map(a => a.creditCardId));
  for (const c of cards) if (!fed.has(c.id) && !fake.card.has(c.id)) unread.push({ key: `card:${c.id}`, label: c.last4 ? `${c.name} (${c.last4})` : c.name, why: 'This card is not in the bank feed, so its balance is unknown. Type what is owed as a negative number.', amount: true });
  const end = new Date(Math.min(now.getTime(), Date.parse(`${addDays(asOf, 1)}T07:59:59Z`)));
  for (const l of loans) {
    if (fake.loan.has(l.id)) continue;
    const s = summarizeLoan(l, end), key = `loan:${l.id}`;
    const last = l.entries.filter(e => e.kind === 'statement' && e.balanceCents != null && e.postedAt <= end).sort((a, b) => b.postedAt.getTime() - a.postedAt.getTime())[0];
    if (s.balanceCents == null) { unread.push({ key, label: l.name, why: 'No statement balance is recorded for this loan. Type what is owed as a negative number.', amount: true }); continue; }
    const date = l.kind === 'installment' ? asOf : laDay(last!.postedAt);
    balances.push({ key, group: 'loan', name: l.name, cents: -s.balanceCents, date, source: l.kind === 'installment' ? 'computed from the payment schedule' : 'last statement' });
    if (l.kind === 'installment') unread.push({ key, label: l.name, why: 'The balance is worked out from the payment schedule, not read from the lender. Check it.', amount: true });
    else stale(key, l.name, date);
  }
  return { balances, unread };
}

/** The Darkbloom balance from the ledger's month tally (owner only). Never throws: an unread balance becomes a line to fill in. */
async function loadDarkbloom(userId: number, asOf: string, fetchFn: typeof fetch): Promise<{ balance: BalanceRow | null; unread: UnreadItem | null }> {
  const base = process.env.BLOOM_LEDGER_URL;
  if (!(await isOwner(userId)) || !base) return { balance: null, unread: null };
  const miss = (why: string) => ({ balance: null, unread: { key: 'darkbloom', label: 'Darkbloom balance', why, amount: true } });
  try {
    const r = await fetchFn(`${base.replace(/\/+$/, '')}/v1/tally/monthly?month=${asOf.slice(0, 7)}`, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return miss(`The ledger answered HTTP ${r.status}.`);
    const b = ((await r.json()) as TallyMonth).balances;
    const date = b?.as_of ? laDay(new Date(b.as_of)) : null;
    if (b?.withdrawable_cents == null || !date) return miss('The ledger gave no balance for the month.');
    if (date > asOf) return miss(`The ledger's balance is from ${date}, after the snapshot day.`);
    return { balance: { key: 'darkbloom', group: 'darkbloom', name: 'Darkbloom balance (withdrawable)', cents: b.withdrawable_cents, date, source: 'bloom-ledger' }, unread: null };
  } catch { return miss('The ledger did not answer.'); }
}

async function loadInput(userId: number, asOf: string, now: Date, late: boolean, dark: Awaited<ReturnType<typeof loadDarkbloom>>): Promise<SnapshotInput> {
  const marks = await loadMarks(userId);
  const [orders, meta, cards, evidence, goLives, bal, links, commissions, payouts] = await Promise.all([
    loadOrders(userId, { charges: true }),
    prisma.order.findMany({
      where: { userId },
      select: {
        id: true, orderNumber: true, itemDescription: true, paidBy: true, trackingNumbers: true, orderDate: true, platform: true, bfmrReceived: true, bfmrStatus: true, bgCredited: true, bgPaidAt: true, bgPaidAmount: true, bgShortPaid: true,
        cancelled: true, buyer: { select: { name: true } }, giftCards: { select: { value: true, ccSubmittedAt: true, ccPurchasePrice: true } },
      },
    }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true } }),
    loadEvidence(userId), loadGoLives(userId), loadBalances(userId, asOf, now, marks),
    prisma.bankMatch.findMany({ where: { userId, kind: { in: ['cashback', 'order_charge', 'order_cancel_refund'] }, txn: { postedDate: { lte: asOf } } }, select: { kind: true, refId: true, amountCents: true, note: true, txn: { select: { postedDate: true } } } }),
    listCommissions(userId), loadPayoutOrders(userId, now),
  ]);
  const stamps = await loadStamps(orders.map(o => o.id));
  const ctx = { goLives, now };
  const events = new Map(orders.map(o => [o.id, datedEvents(o, stamps.get(o.id) ?? [], evidence.get(o.id), ctx)]));
  const delivery = await loadDeliveryVsReceived(userId, meta.filter(m => !m.cancelled && m.buyer)).catch(() => new Map());
  const info = new Map<number, OrderInfo>(meta.map(m => {
    const v = delivery.get(m.id), rec = v?.received;
    const sent = m.giftCards.filter(g => g.ccSubmittedAt != null);
    return [m.id, {
      orderNumber: m.orderNumber, item: m.itemDescription, buyer: m.buyer?.name ?? null, paidBy: m.paidBy, shortPaid: (m.bgShortPaid ?? 0) > 0.01,
      groupHas: rec?.state === 'received' ? !(rec.at && laDay(rec.at) > asOf) : rec?.state === 'not_yet' ? false : null,
      carrierDelivered: v ? v.delivered.state === 'delivered' && laDay(v.delivered.at) <= asOf : null,
      giftCards: { count: m.giftCards.length, sent: sent.length, faceCents: m.giftCards.reduce((s, g) => s + cents(g.value), 0), sentPriceCents: sent.reduce((s, g) => s + cents(g.ccPurchasePrice), 0) },
    }];
  }));
  const cancelled = new Set(meta.filter(m => m.cancelled).map(m => m.id));
  const back = new Map<number, number>();
  for (const l of links) if (cancelled.has(l.refId) && l.kind !== 'cashback') back.set(l.refId, (back.get(l.refId) ?? 0) + (l.kind === 'order_charge' ? l.amountCents : -l.amountCents));

  // Payouts the group sent in the last 30 days with no deposit linked. Only when a bank feed exists: without one every payout looks unseen.
  const recent = payouts.feedStart == null ? [] : payouts.all.filter(p => !p.preFeed && p.openCents > 0 && p.paidDay <= asOf && p.paidDay >= addDays(asOf, -30));
  const unread: UnreadItem[] = [...bal.unread, ...(dark.unread ? [dark.unread] : [])];
  unread.push({
    key: 'undeposited', label: 'Payouts sent to you and not in the bank yet', amount: true,
    why: payouts.feedStart == null ? 'There is no bank feed to check payouts against.' : 'The app lists payouts from the last 30 days with no linked deposit. A deposit that is only unlinked shows here too.',
  });
  unread.push({ key: 'count', label: 'A count of the goods and gift cards you hold', why: 'The app only knows what the orders say. Count and photograph what is there; type the value at cost.', amount: true });
  unread.push({ key: 'other', label: 'Accounts the app does not list (PayPal, Venmo, Cash App, store balances, cash)', why: 'They are not connected.', amount: true });
  const fakeCommission = marks.madeUp('commission');
  const paidBy = (c: { paid: boolean; paidDate: string | null }) => c.paid && (c.paidDate == null || c.paidDate <= asOf);
  return {
    asOf, now, late, orders, events, info,
    cashbackLinks: links.filter(l => l.kind === 'cashback').map(l => ({ orderId: l.refId, ...parseCashbackNote(l.note, l.amountCents) })),
    cardNames: new Map(cards.map(c => [c.id, c.last4 ? `${c.name} (${c.last4})` : c.name])),
    cancelledOwed: [...back].filter(([, c]) => c > 0).map(([orderId, c]) => ({ orderId, cents: c })),
    balances: [...bal.balances, ...(dark.balance ? [dark.balance] : [])],
    commissions: [...commissions.owed, ...commissions.paid].filter(c => c.date <= asOf && !paidBy(c) && !fakeCommission.has(c.id)).map(c => ({ id: c.id, orderId: c.orderId, payee: c.payee, day: c.date, cents: c.amountCents })),
    undeposited: recent.map(p => ({ orderId: p.orderId, orderNumber: p.orderNumber, group: p.buyerName ?? 'No group', day: p.paidDay, cents: p.openCents })),
    unread: unread.filter((u, n) => unread.findIndex(x => x.key === u.key) === n),
  };
}

export type TakeOpts = { now?: Date; asOf?: string; trigger?: 'button' | 'scheduled'; fetchFn?: typeof fetch };

/** Take one. Each press makes a new record; an earlier one is never touched. The scheduled run happens once per user and day. */
export async function takeSnapshot(userId: number, opts: TakeOpts = {}): Promise<{ id: number; asOf: string; hash: string } | { exists: number }> {
  const now = opts.now ?? new Date(), today = laDay(now);
  const asOf = opts.asOf ?? today, trigger = opts.trigger ?? 'button';
  if (!isRealDay(asOf) || asOf > today || asOf < addDays(today, -BACKDATE_DAYS)) throw new HttpError(400, `the day must be from ${addDays(today, -BACKDATE_DAYS)} to ${today}`);
  const slot = trigger === 'scheduled' ? `scheduled:${asOf}` : null;
  const had = slot ? await prisma.yearEndSnapshot.findFirst({ where: { userId, slot }, select: { id: true } }) : null;
  if (had) return { exists: had.id };
  const dark = await loadDarkbloom(userId, asOf, opts.fetchFn ?? fetch); // before the lock: a slow ledger must not hold up the books
  return exclusive(userId, async () => {
    const payload = JSON.stringify(buildSnapshot(await loadInput(userId, asOf, now, asOf < today, dark)));
    const hash = createHash('sha256').update(payload).digest('hex');
    const row = await prisma.yearEndSnapshot.create({ data: { userId, asOf, takenAt: now, trigger, slot, payload, hash } });
    return { id: row.id, asOf, hash };
  });
}

const itemRow = (x: { id: number; key: string; label: string; amountCents: number; date: string; note: string | null; createdAt: Date }): HandItem =>
  ({ id: x.id, key: x.key, label: x.label, amountCents: x.amountCents, date: x.date, note: x.note, createdAt: x.createdAt.toISOString() });

export async function listSnapshots(userId: number) {
  return prisma.yearEndSnapshot.findMany({ where: { userId }, orderBy: [{ takenAt: 'desc' }, { id: 'desc' }], select: { id: true, asOf: true, takenAt: true, trigger: true, hash: true } });
}

export async function readSnapshot(userId: number, id: number): Promise<{ id: number; asOf: string; trigger: string; hash: string; intact: boolean; payload: YearEndPayload; items: HandItem[] }> {
  const s = await prisma.yearEndSnapshot.findFirst({ where: { id, userId } });
  if (!s) throw new HttpError(404, 'snapshot not found');
  const items = await prisma.yearEndSnapshotItem.findMany({ where: { userId, snapshotId: id }, orderBy: { id: 'asc' } });
  return { id: s.id, asOf: s.asOf, trigger: s.trigger, hash: s.hash, intact: createHash('sha256').update(s.payload).digest('hex') === s.hash, payload: JSON.parse(s.payload), items: items.map(itemRow) };
}

/** The newest snapshot for a day, or null. */
export async function newestSnapshot(userId: number, asOf: string) {
  const s = await prisma.yearEndSnapshot.findFirst({ where: { userId, asOf }, orderBy: [{ takenAt: 'desc' }, { id: 'desc' }], select: { id: true } });
  return s ? readSnapshot(userId, s.id) : null;
}

/** First figures for the opening form, from the newest snapshot of the day before go-live. null without one. */
export async function openingFromSnapshot(userId: number, goLive: string) {
  const s = await newestSnapshot(userId, dayBefore(goLive));
  if (!s) return null;
  const refs = new Map((await prisma.bankAccount.findMany({ where: { userId }, select: { id: true, creditCardId: true, ledgerAccountId: true } })).map(a => [`bank:${a.id}`, accountRef(a)]));
  // A card closed since then has nothing to check.
  const closed = new Set((await prisma.creditCard.findMany({ where: { userId, retiredAt: { not: null } }, select: { id: true } })).map(c => `card:${c.id}`));
  return { asOf: s.asOf, ...openingFigures(s.payload, s.items, k => refs.get(k) ?? null, closed) };
}

export async function addItem(userId: number, snapshotId: number, b: { key?: unknown; label?: unknown; amountCents?: unknown; date?: unknown; note?: unknown }): Promise<HandItem> {
  const s = await prisma.yearEndSnapshot.findFirst({ where: { id: snapshotId, userId }, select: { id: true } });
  if (!s) throw new HttpError(404, 'snapshot not found');
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const key = text(b.key, 120), label = text(b.label, 200);
  if (!key || !label) throw new HttpError(400, 'key and label are required');
  if (typeof b.amountCents !== 'number' || !Number.isSafeInteger(b.amountCents)) throw new HttpError(400, 'amountCents must be a whole number of cents');
  if (!isRealDay(b.date)) throw new HttpError(400, 'date must be a real calendar day, YYYY-MM-DD');
  return itemRow(await prisma.yearEndSnapshotItem.create({ data: { userId, snapshotId, key, label, amountCents: b.amountCents, date: b.date, note: text(b.note, 500) || null } }));
}

export async function exportSnapshot(userId: number, id: number): Promise<{ name: string; body: string }> {
  const s = await readSnapshot(userId, id);
  return { name: `year-end-${s.asOf}-${s.id}.csv`, body: snapshotCsv(s.payload, s.hash, s.items) };
}

export { latestItems };

/** The automatic run: every user with orders or bank accounts, books on or off, because the day cannot be read again later. */
export async function runScheduledSnapshots(now = new Date(), fetchFn?: typeof fetch): Promise<{ taken: number; failed: number }> {
  const due = dueAsOf(now), out = { taken: 0, failed: 0 };
  if (!due) return out;
  const [users, withOrders, withBank] = await Promise.all([
    prisma.user.findMany({ select: { id: true } }),
    prisma.order.groupBy({ by: ['userId'] }), prisma.bankAccount.groupBy({ by: ['userId'] }),
  ]);
  const active = new Set([...withOrders, ...withBank].map(r => r.userId));
  for (const u of users) {
    if (!active.has(u.id)) continue;
    try { if ('id' in await takeSnapshot(u.id, { now, asOf: due.asOf, trigger: 'scheduled', fetchFn })) out.taken++; }
    catch (e) { out.failed++; console.error('[year-end] snapshot failed for user', u.id, e instanceof Error ? e.message : 'error'); }
  }
  return out;
}
