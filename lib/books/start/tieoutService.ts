// Database side of the opening tie-out: loads the live opening entry and the real figures the app holds, keeps what the owner typed,
// and records "these are real". It never posts to the ledger.
import { prisma, getSetting, upsertSetting } from '../../db';
import { PrismaStore } from '../prismaStore.ts';
import { exclusive } from '../exclusive.ts';
import { getGoLive } from '../service.ts';
import { accountRef } from '../bankPostings.ts';
import { labeller } from '../bank/accountLabel.ts';
import { HttpError } from '../bank/service.ts';
import { isOwner } from '../../owner.ts';
import { laDay } from '../dates.ts';
import { newestSnapshot } from '../yearEnd/service.ts';
import { type HandItem, latestItems } from '../yearEnd/snapshot.ts';
import { CONFIRM_KEY, TIEOUT_KEY, confirmedOpening } from './confirm.ts';
import { type Expected, type TieInput, type TieOut, EMPTY_TIE, buildTieOut } from './tieout.ts';

async function readTieInput(userId: number): Promise<TieInput> {
  const v = (await getSetting(userId, TIEOUT_KEY))?.value;
  if (!v) return EMPTY_TIE;
  try { return { ...EMPTY_TIE, ...JSON.parse(v) }; } catch { return EMPTY_TIE; }
}

const openingEntry = (userId: number) => prisma.journalEntry.findFirst({ where: { userId, source: 'opening', reversedAt: null }, orderBy: { id: 'desc' } });

/** null when no opening is saved. */
export async function openingTieOut(userId: number): Promise<TieOut | null> {
  const entry = await openingEntry(userId);
  if (!entry) return null;
  const day = entry.date;
  const [lines, ledger, banks, cards, loans, orders, input, owner, snap] = await Promise.all([
    new PrismaStore().ledgerLines(userId), new PrismaStore().listAccounts(userId),
    prisma.bankAccount.findMany({ where: { userId, hidden: false }, include: { balances: { where: { date: day } } }, orderBy: { id: 'asc' } }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true, retiredAt: true }, orderBy: { id: 'asc' } }),
    prisma.loan.findMany({ where: { userId }, select: { id: true, name: true }, orderBy: { id: 'asc' } }),
    prisma.order.findMany({ where: { userId }, select: { id: true, platform: true, orderNumber: true, itemDescription: true } }),
    readTieInput(userId), isOwner(userId), newestSnapshot(userId, day),
  ]);
  const label = labeller(cards);
  const hand: Map<string, HandItem> = snap ? latestItems(snap.items) : new Map();
  const expected: Expected[] = [];
  const known = new Map<string, { cents: number; source: string }>();
  const add = (key: string, section: Expected['section'], name: string, ref: string | number | null) => {
    if (!expected.some(e => e.key === key)) expected.push({ key, section, name, systemKey: typeof ref === 'string' ? ref : null, accountId: typeof ref === 'number' ? ref : null });
  };
  const fromHand = (key: string, handKey: string) => {
    const h = hand.get(handKey);
    if (h && !known.has(key)) known.set(key, { cents: h.amountCents, source: `typed in the year-end snapshot for ${h.date}` });
  };
  // Two feed accounts can share one card or ledger account: the real figure is their sum, and unknown when one of them is unknown.
  const feeds = new Map<string, { name: string; section: Expected['section']; ref: string | number | null; parts: (number | null)[]; how: Set<string> }>();
  for (const b of banks) {
    if (b.closedOn && b.closedOn <= day) continue;
    const ref = accountRef(b), key = ref == null ? `unmapped:${b.id}` : String(ref);
    const f = feeds.get(key) ?? { name: ref == null ? `${label(b)} (not mapped to a ledger account, so the opening cannot hold it)` : label(b), section: b.creditCardId != null ? 'card' as const : 'bank' as const, ref, parts: [], how: new Set<string>() };
    const st = b.balances.find(x => x.source === 'manual') ?? b.balances[0], h = hand.get(`bank:${b.id}`);
    if (st?.source !== 'manual' && h) { f.parts.push(h.amountCents); f.how.add(`typed in the year-end snapshot for ${h.date}`); }
    else if (st) { f.parts.push(st.balanceCents); f.how.add(`${st.source === 'manual' ? 'statement balance typed' : 'bank balance'} for ${st.date}`); }
    else f.parts.push(null);
    feeds.set(key, f);
  }
  for (const [key, f] of feeds) {
    add(key, f.section, f.name, f.ref);
    if (f.parts.every((x): x is number => x != null)) known.set(key, { cents: f.parts.reduce((s, x) => s + x, 0), source: [...f.how].join(', ') });
  }
  for (const a of ledger) if (/^10\d\d$/.test(a.code) && a.systemKey == null && a.creditCardId == null && a.active) add(String(a.id), 'bank', `${a.code} ${a.name}`, a.id);
  for (const c of cards) if (!c.retiredAt || feeds.has(`card:${c.id}`)) { add(`card:${c.id}`, 'card', c.last4 ? `${c.name} (${c.last4})` : c.name, `card:${c.id}`); fromHand(`card:${c.id}`, `card:${c.id}`); }
  for (const l of loans) { add(`loan:${l.id}`, 'loan', l.name, `loan:${l.id}`); fromHand(`loan:${l.id}`, `loan:${l.id}`); }
  add('undeposited_payouts', 'other', 'Payouts received, not yet deposited', 'undeposited_payouts'); fromHand('undeposited_payouts', 'undeposited');
  if (owner) { add('darkbloom_balance', 'other', 'Darkbloom balance', 'darkbloom_balance'); fromHand('darkbloom_balance', 'darkbloom'); }
  const byId = new Map(orders.map(o => [o.id, o]));
  return buildTieOut({
    entryId: entry.id, date: day, lines, expected, known, input,
    orderLabel: id => { const o = byId.get(id); return o ? [o.platform, o.orderNumber, o.itemDescription].filter(Boolean).join(' ') : `Order #${id}`; },
  });
}

export async function saveTieInput(userId: number, b: { actual?: unknown; counted?: unknown; extra?: unknown }): Promise<void> {
  const cur = await openingTieOut(userId);
  if (!cur) throw new HttpError(409, 'save the opening balances first');
  const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
  const keys = new Set(cur.rows.map(r => r.key)), stock = new Set(cur.stock.map(s => s.orderId));
  const actual: Record<string, number> = {};
  for (const [k, v] of Object.entries((b.actual && typeof b.actual === 'object' ? b.actual : {}) as Record<string, unknown>)) {
    if (v == null) continue;
    if (!keys.has(k) || k === 'inventory') throw new HttpError(400, 'unknown row');
    if (!whole(v)) throw new HttpError(400, 'amounts must be whole cents');
    actual[k] = v;
  }
  if (b.counted != null && (!Array.isArray(b.counted) || b.counted.some(x => !whole(x) || !stock.has(x)))) throw new HttpError(400, 'counted must list orders in the opening');
  const extra = (Array.isArray(b.extra) ? b.extra : []).slice(0, 200).map((x: { label?: unknown; cents?: unknown } | null) => {
    if (typeof x?.label !== 'string' || !x.label.trim() || !whole(x.cents)) throw new HttpError(400, 'each extra item needs a name and an amount');
    return { label: x.label.trim().slice(0, 200), cents: x.cents };
  });
  await upsertSetting(userId, TIEOUT_KEY, JSON.stringify({ actual, counted: (b.counted as number[] | null | undefined) ?? null, extra } satisfies TieInput));
}

/** The owner says the saved opening is real. With rows missing or off a reason is needed, and it is kept. */
export function confirmOpening(userId: number, b: { entryId?: unknown; reason?: unknown }, now = new Date()): Promise<void> {
  return exclusive(userId, async () => {
    const [entry, t, goLive] = await Promise.all([openingEntry(userId), openingTieOut(userId), getGoLive(userId)]);
    if (!entry || !t) throw new HttpError(409, 'save the opening balances first');
    if (b.entryId !== entry.id) throw new HttpError(409, 'the opening changed; look at it again');
    if (laDay(entry.createdAt) < goLive) throw new HttpError(409, `the real opening has to be saved on or after ${goLive}`);
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
    const off = t.rows.filter(r => r.differenceCents !== 0).length;
    if (off && !reason) throw new HttpError(409, `${off} row${off === 1 ? ' is' : 's are'} not checked or not matching: fix ${off === 1 ? 'it' : 'them'}, or give a reason`);
    await upsertSetting(userId, CONFIRM_KEY, JSON.stringify({ entryId: entry.id, at: now.toISOString(), reason: reason || null }));
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'opening_confirmed', entity: 'JournalEntry', entityId: String(entry.id), after: JSON.stringify({ reason: reason || null, rowsOff: off, differenceCents: t.equity.differenceCents }) } });
  });
}

export function unconfirmOpening(userId: number): Promise<void> {
  return exclusive(userId, async () => {
    const c = await confirmedOpening(userId);
    if (!c) return;
    await prisma.setting.deleteMany({ where: { userId, key: CONFIRM_KEY } });
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'opening_unconfirmed', entity: 'JournalEntry', entityId: String(c.entryId) } });
  });
}
