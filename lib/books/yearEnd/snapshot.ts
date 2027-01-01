// The year-end snapshot, pure part: turns loaded rows into the frozen record and its CSV. No database, no clock.
//
// Goods, gift cards and the money groups owe come from buildOpening, the code that makes the opening balance entry, run with empty
// figures and go-live = the day after `asOf`. So the snapshot and the opening agree by construction. The rest (account balances,
// refunds and cashback to come, commissions, payouts not seen in the bank) the opening flow leaves to be typed or does not carry.
import { buildOpening, EMPTY_OPENING, type OpeningInput } from '../opening.ts';
import { type OrderForBooks, cbTriple, orderDay, orderState, returnShares, taxFillCents } from '../orderPostings.ts';
import { cents, decimalCents } from '../money.ts';
import { addDays } from '../dates.ts';
import { toCsv, type CsvCell } from '../csv.ts';

export type OrderInfo = {
  orderNumber: string | null; item: string | null; buyer: string | null; paidBy: string | null;
  /** The buying group said it has the goods, on or before the snapshot day. */
  groupHas: boolean | null;
  carrierDelivered: boolean | null;
  /** The group finished paying and paid less than expected: nothing more is owed. */
  shortPaid: boolean;
  giftCards: { count: number; sent: number; faceCents: number; sentPriceCents: number };
};

export type StockRow = { orderId: number; orderNumber: string | null; store: string; item: string | null; day: string; cents: number; /** The card was charged this much more than the recorded cost (usually sales tax). */ chargedMoreCents: number; note: string };
export type OwedRow = { orderId: number; orderNumber: string | null; store: string; item: string | null; day: string; group: string; cents: number; costCents: number; groupHas: 'yes' | 'no' | 'unknown'; note: string };
export type RefundRow = { orderId: number; orderNumber: string | null; store: string; day: string; cents: number; note: string };
export type CashbackRow = { source: string; kind: 'card' | 'amex' | 'portal'; expectedCents: number; receivedCents: number; openCents: number; orders: number };
export type BalanceRow = { key: string; group: 'bank' | 'card' | 'loan' | 'darkbloom'; name: string; /** As the account holder sees it: money owed is negative. */ cents: number; date: string; source: string };
export type CommissionRow = { id: number; orderId: number; payee: string; day: string; cents: number };
export type UndepositedRow = { orderId: number; orderNumber: string | null; group: string; day: string; cents: number };
/** Something the app could not read or cannot be sure of. `amount`: a figure the owner can add by hand. */
export type UnreadItem = { key: string; label: string; why: string; amount: boolean };

export type YearEndPayload = {
  version: 1; asOf: string; takenAt: string; late: boolean;
  goods: StockRow[]; giftCards: StockRow[]; owed: OwedRow[]; refunds: RefundRow[]; cashback: CashbackRow[];
  balances: BalanceRow[]; commissions: CommissionRow[]; undeposited: UndepositedRow[];
  unread: UnreadItem[];
  totals: Record<'goods' | 'giftCards' | 'owed' | 'owedNotReceived' | 'refunds' | 'cashback' | 'bank' | 'card' | 'loan' | 'commissions' | 'undeposited', number>;
};

export const PART_PAID_NOTE = 'Part paid', UNSENT_NOTE = 'Unsent cards of a part-sold order';

export type CashbackLink = { orderId: number; cb: number; ax: number; portal: number };

export type SnapshotInput = {
  asOf: string; now: Date;
  late: boolean;
  orders: OrderForBooks[];
  events: Map<number, Map<string, string>>;
  info: Map<number, OrderInfo>;
  /** Cashback credits already linked to bank rows on or before asOf. */
  cashbackLinks: CashbackLink[];
  cardNames: Map<number, string>;
  /** Cancelled orders the card was charged for and not fully refunded, from the bank links. */
  cancelledOwed: { orderId: number; cents: number }[];
  balances: BalanceRow[];
  commissions: CommissionRow[];
  undeposited: UndepositedRow[];
  unread: UnreadItem[];
};

const sum = <T>(a: readonly T[], f: (x: T) => number) => a.reduce((s, x) => s + f(x), 0);

export function buildSnapshot(i: SnapshotInput): YearEndPayload {
  const goLive = addDays(i.asOf, 1);
  const byId = new Map(i.orders.map(o => [o.id, o]));
  const built = buildOpening(i.orders, EMPTY_OPENING, { goLive, now: i.now, events: i.events });
  // What buildOpening used, plus what it inferred: every event it treated as before the opening day.
  const ev = new Map([...i.events].map(([id, m]) => [id, new Map(m)]));
  for (const s of built.stamps) (ev.get(s.orderId) ?? ev.set(s.orderId, new Map()).get(s.orderId)!).set(s.event, s.date);
  const head = (id: number) => { const o = byId.get(id)!, n = i.info.get(id); return { orderId: id, orderNumber: n?.orderNumber ?? null, store: o.platform, item: n?.item ?? null, day: orderDay(o) }; };
  const more = (o: OrderForBooks) => { const f = taxFillCents(o); return f == null ? 0 : f - costOf(o); };
  const cardNote = (id: number) => {
    const g = i.info.get(id)?.giftCards;
    if (!g || g.count === 0) return 'No gift cards are recorded on this order yet';
    return `${g.count} card${g.count === 1 ? '' : 's'}, face ${decimalCents(g.faceCents)}${g.sent ? `; ${g.sent} sent to the buyer and not paid yet, for ${decimalCents(g.sentPriceCents)}` : ''}`;
  };

  const goods: StockRow[] = [], giftCards: StockRow[] = [], owed: OwedRow[] = [];
  for (const l of built.desired[0]?.lines ?? []) {
    if (l.orderId == null) continue;
    const o = byId.get(l.orderId)!, n = i.info.get(o.id);
    if (l.account === 'inventory_goods') goods.push({ ...head(o.id), cents: l.amountCents, chargedMoreCents: more(o), note: o.buyerId != null && o.salePrice == null ? 'Has a group but no sale price, so it counts as goods on hand' : '' });
    // Stock left on an order that already sold: its unsent cards.
    else if (l.account === 'inventory_giftcards' && (ev.get(o.id)?.get('sold') ?? goLive) < goLive) giftCards.push({ ...head(o.id), cents: l.amountCents, chargedMoreCents: 0, note: UNSENT_NOTE });
    else if (l.account === 'inventory_giftcards') giftCards.push({ ...head(o.id), cents: l.amountCents, chargedMoreCents: more(o), note: cardNote(o.id) });
    else owed.push({
      ...head(o.id), group: n?.paidBy ?? n?.buyer ?? 'No group', cents: l.amountCents, costCents: carriedCost(o),
      groupHas: n?.groupHas == null ? 'unknown' : n.groupHas ? 'yes' : 'no',
      note: n?.groupHas ? '' : n?.carrierDelivered ? 'Carrier says delivered; the group has not confirmed it' : 'The group has not confirmed it has the goods',
    });
  }
  for (const o of i.orders) {
    if (o.cancelled || o.ignoredByRule || orderDay(o) > i.asOf) continue;
    const e = ev.get(o.id) ?? new Map<string, string>();
    const st = orderState(o, i.now, e);
    const before = (k: string) => (e.get(k) ?? '') !== '' && e.get(k)! < goLive;
    if (!st.sold || !before('sold')) continue;
    // Part paid: the opening drops an order once any payment is in; the rest is still owed. A finished payment (or a claim) settles it.
    if (st.paid && before('paid') && !st.finalPay && !i.info.get(o.id)?.shortPaid && !(o.bgClaimPaidAmount && o.bgClaimPaidAmount > 0)) {
      const rest = cents(o.salePrice) - cents(o.bgPaidAmount);
      const n = i.info.get(o.id);
      if (rest > 0) owed.push({ ...head(o.id), group: n?.paidBy ?? n?.buyer ?? 'No group', cents: rest, costCents: 0, groupHas: 'yes', note: `${PART_PAID_NOTE}; this is the rest. The opening balance does not carry it` });
    }
  }

  // Refunds to come: returns opened and not refunded, and cancelled orders the card was charged for.
  const refunds: RefundRow[] = [];
  for (const o of i.orders) {
    if (o.cancelled || o.ignoredByRule || orderDay(o) > i.asOf) continue;
    const shares = returnShares(o);
    for (const r of o.returns) {
      if (r.status === 'rejected' || r.status === 'cancelled') continue;
      if (r.status === 'refunded') { const d = i.events.get(o.id)?.get(`refunded:${r.id}`); if (!d || d <= i.asOf) continue; }
      const c = r.refundAmount != null ? cents(r.refundAmount) : shares.get(r.id) ?? 0;
      const h = head(o.id);
      refunds.push({ orderId: h.orderId, orderNumber: h.orderNumber, store: h.store, day: h.day, cents: c, note: `Return of ${r.quantity}, ${r.status.replace('_', ' ')}; the amount is the recorded cost, the store may pay a different one` });
    }
  }
  for (const c of i.cancelledOwed) { const h = head(c.orderId); refunds.push({ orderId: h.orderId, orderNumber: h.orderNumber, store: h.store, day: h.day, cents: c.cents, note: 'Cancelled order: charged, and the refund is not linked to a bank row' }); }

  const cashback = cashbackOpen(i);
  const unread = [...i.unread];
  for (const c of cashback) if (c.openCents > 0) unread.push({
    key: `cashback:${c.kind}:${c.source}`, label: `${c.source}: ${c.kind === 'portal' ? 'portal cashback' : c.kind === 'amex' ? 'Amex offer credits' : 'card cashback'} still to come`, amount: true,
    why: c.receivedCents === 0
      ? 'No credit for this is linked to a bank row, so the amount shown is everything ever expected. Look up what is still pending.'
      : 'The amount shown is what was expected less the credits linked to bank rows. Check it against the account.',
  });
  const noCost = [...goods, ...giftCards].filter(r => cents(byId.get(r.orderId)!.cost) === 0).length;
  if (noCost) unread.push({ key: 'nocost', label: `${noCost} order${noCost === 1 ? '' : 's'} on hand with no purchase price`, why: 'The value at cost is too low by what they cost.', amount: true });
  const noPrice = goods.filter(r => r.note.startsWith('Has a group')).length;
  if (noPrice) unread.push({ key: 'noprice', label: `${noPrice} order${noPrice === 1 ? '' : 's'} with a group but no sale price`, why: 'Counted as goods on hand at cost, not as money owed. Fill in the sale price if the group already has them.', amount: false });

  const total = (g: BalanceRow['group']) => sum(i.balances.filter(b => b.group === g), b => b.cents);
  const day = (a: { day: string; orderId: number }, b: { day: string; orderId: number }) => a.day.localeCompare(b.day) || a.orderId - b.orderId;
  goods.sort(day); giftCards.sort(day); refunds.sort(day);
  owed.sort((a, b) => a.group.localeCompare(b.group) || day(a, b));
  return {
    version: 1, asOf: i.asOf, takenAt: i.now.toISOString(), late: i.late,
    goods, giftCards, owed, refunds, cashback, balances: i.balances, commissions: i.commissions, undeposited: i.undeposited, unread,
    totals: {
      goods: sum(goods, r => r.cents), giftCards: sum(giftCards, r => r.cents), owed: sum(owed, r => r.cents), owedNotReceived: sum(owed.filter(r => r.groupHas !== 'yes'), r => r.cents),
      refunds: sum(refunds, r => r.cents), cashback: sum(cashback, r => r.openCents), bank: total('bank'), card: total('card'), loan: total('loan'),
      commissions: sum(i.commissions, r => r.cents), undeposited: sum(i.undeposited, r => r.cents),
    },
  };
}

const costOf = (o: OrderForBooks) => cents((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0));
const rewards = (o: OrderForBooks) => { const c = cbTriple(o); return c.cb + c.pc + c.ax; };
/** Cost of an owed order the way the books carry it: less cashback and refunded units. */
const carriedCost = (o: OrderForBooks) => {
  const shares = returnShares(o);
  return Math.max(0, costOf(o) - rewards(o) - sum(o.returns.filter(r => r.status === 'refunded'), r => shares.get(r.id) ?? 0));
};

function cashbackOpen(i: SnapshotInput): CashbackRow[] {
  const got = new Map<number, { cb: number; ax: number; portal: number }>();
  for (const l of i.cashbackLinks) { const g = got.get(l.orderId) ?? { cb: 0, ax: 0, portal: 0 }; g.cb += l.cb; g.ax += l.ax; g.portal += l.portal; got.set(l.orderId, g); }
  const rows = new Map<string, CashbackRow>();
  const add = (kind: CashbackRow['kind'], source: string, expected: number, received: number) => {
    if (!expected && !received) return;
    const k = `${kind}|${source}`;
    const r = rows.get(k) ?? { source, kind, expectedCents: 0, receivedCents: 0, openCents: 0, orders: 0 };
    r.expectedCents += expected; r.receivedCents += received; r.openCents += Math.max(0, expected - received); r.orders++;
    rows.set(k, r);
  };
  for (const o of i.orders) {
    if (o.cancelled || o.ignoredByRule || orderDay(o) > i.asOf) continue;
    const g = got.get(o.id) ?? { cb: 0, ax: 0, portal: 0 };
    const card = o.cardId != null ? i.cardNames.get(o.cardId) ?? `Card #${o.cardId}` : 'No card set';
    const c = cbTriple(o); // less what a return takes back
    add('card', card, c.cb, g.cb);
    add('amex', card, c.ax, g.ax);
    add('portal', 'Shopping portals', c.pc, g.portal);
  }
  return [...rows.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.source.localeCompare(b.source));
}

export type HandItem = { id: number; key: string; label: string; amountCents: number; date: string; note: string | null; createdAt: string };
/** The figure that counts for each key: the last one added. */
export function latestItems(items: readonly HandItem[]): Map<string, HandItem> {
  return new Map([...items].sort((a, b) => a.id - b.id).map(x => [x.key, x]));
}

/**
 * The opening form's first figures: this record's balances, with a figure added by hand winning. `ref` maps a bank row's key to its
 * card or ledger account (null = not in the books). `check` names every amount the record did not know or was not sure of.
 */
export function openingFigures(p: YearEndPayload, items: readonly HandItem[], ref: (key: string) => string | number | null, closed: ReadonlySet<string> = new Set()): { input: OpeningInput; check: string[] } {
  const hand = latestItems(items), cents = new Map(p.balances.map(b => [b.key, b.cents]));
  for (const [k, h] of hand) cents.set(k, h.amountCents);
  const sums = new Map<string | number, number>();
  for (const [key, c] of cents) {
    const to = key.startsWith('bank:') ? ref(key) : /^(card|loan):\d+$/.test(key) ? key : null;
    if (to != null) sums.set(to, (sums.get(to) ?? 0) + c);
  }
  // owed is negative in the record and positive on the form; `0 -` keeps a zero from becoming -0
  const owed = (kind: 'card' | 'loan') => [...sums].filter(([k]) => typeof k === 'string' && k.startsWith(`${kind}:`)).map(([k, c]) => ({ id: Number(String(k).slice(5)), cents: 0 - c }));
  return {
    input: {
      banks: [...sums].flatMap(([k, c]) => (typeof k === 'number' ? [{ accountId: k, cents: c }] : [])),
      cards: owed('card').map(x => ({ cardId: x.id, cents: x.cents })),
      loans: owed('loan').map(x => ({ loanId: x.id, cents: x.cents })),
      darkbloomCents: cents.get('darkbloom') ?? 0,
      undepositedCents: hand.get('undeposited')?.amountCents ?? p.totals.undeposited,
    },
    check: p.unread.filter(u => u.amount && !closed.has(u.key) && /^((bank|card|loan):\d+|darkbloom|undeposited)$/.test(u.key) && !hand.has(u.key)).map(u => `${u.label}: ${u.why.replace(' as a negative number', '')}`),
  };
}

export function snapshotCsv(p: YearEndPayload, hash: string, items: readonly HandItem[]): string {
  const d = decimalCents;
  const rows: CsvCell[][] = [];
  const sec = (name: string, total: number | null, body: CsvCell[][]) => { rows.push(...body.map(b => [name, ...b])); if (total != null) rows.push([name, '', '', 'TOTAL', '', d(total), '']); };
  sec('Goods on hand, at cost', p.totals.goods, p.goods.map(r => [r.orderId, r.day, r.store, [r.orderNumber, r.item].filter(Boolean).join(' '), d(r.cents), [r.note, r.chargedMoreCents ? `card was charged ${d(r.chargedMoreCents)} more` : ''].filter(Boolean).join('; ')]));
  sec('Gift cards on hand, at cost', p.totals.giftCards, p.giftCards.map(r => [r.orderId, r.day, r.store, [r.orderNumber, r.item].filter(Boolean).join(' '), d(r.cents), r.note]));
  sec('Owed by groups', p.totals.owed, p.owed.map(r => [r.orderId, r.day, r.group, [r.store, r.orderNumber, r.item].filter(Boolean).join(' '), d(r.cents), [`cost ${d(r.costCents)}`, `group has it: ${r.groupHas}`, r.note].filter(Boolean).join('; ')]));
  sec('Refunds to come', p.totals.refunds, p.refunds.map(r => [r.orderId, r.day, r.store, r.orderNumber, d(r.cents), r.note]));
  sec('Cashback to come', p.totals.cashback, p.cashback.map(r => ['', '', r.source, r.kind, d(r.openCents), `expected ${d(r.expectedCents)}, linked to bank rows ${d(r.receivedCents)}, ${r.orders} orders`]));
  sec('Payouts sent, not seen in the bank', p.totals.undeposited, p.undeposited.map(r => [r.orderId, r.day, r.group, r.orderNumber, d(r.cents), 'the day is the best known payment day']));
  sec('Unpaid commissions', p.totals.commissions, p.commissions.map(r => [r.orderId, r.day, r.payee, '', d(r.cents), '']));
  for (const [g, name] of [['bank', 'Bank accounts'], ['card', 'Credit cards (owed is negative)'], ['loan', 'Loans (owed is negative)'], ['darkbloom', 'Darkbloom balance']] as const) {
    sec(name, null, p.balances.filter(b => b.group === g).map(b => ['', b.date, b.name, '', d(b.cents), b.source]));
  }
  sec('Could not be read', null, p.unread.map(u => ['', '', u.label, u.key, '', u.why]));
  const live = new Set([...latestItems(items).values()].map(x => x.id));
  sec('Added by hand', null, items.map(x => ['', x.date, x.label, x.key, d(x.amountCents), [x.note, `added ${x.createdAt}`, live.has(x.id) ? '' : 'replaced by a later entry'].filter(Boolean).join('; ')]));
  rows.push(['Record', '', p.asOf, '', '', '', `as of ${p.asOf}, taken ${p.takenAt}${p.late ? ' (late)' : ''}, fingerprint ${hash}`]);
  return toCsv(['Section', 'Order', 'Date', 'Store, group or account', 'Detail', 'Amount', 'Note'], rows);
}

/**
 * The Dec 31 that an automatic snapshot is due for, or null. Due from 23:55 Los Angeles time on December 31. A server that was off
 * then still takes it through January 7, marked late (the orders are read as they stand at that moment).
 */
export function dueAsOf(now: Date): { asOf: string; late: boolean } | null {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const g = (t: string) => Number(parts.find(p => p.type === t)!.value);
  const y = g('year'), m = g('month'), d = g('day');
  if (m === 12 && d === 31 && g('hour') === 23 && g('minute') >= 55) return { asOf: `${y}-12-31`, late: false };
  if (m === 1 && d <= 7) return { asOf: `${y - 1}-12-31`, late: true };
  return null;
}
