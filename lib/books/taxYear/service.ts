// The 2026 view: the live books' own posting code run over 2026 source rows into a ShadowStore. It reads the database and writes one
// thing only, the owner's answer about January 1 stock (its own setting). It never reads the live journal's trial entries or opening
// to build a figure; the live opening entry is only compared with, at the end.
import { prisma, getSetting, upsertSetting } from '../../db';
import { isOwner } from '../../owner.ts';
import { sumLoanCostCents } from '../../loans.ts';
import { orderDay as dayOf } from '../../formatOrderDate.ts';
import { PrismaStore } from '../prismaStore.ts';
import { DEFAULT_GO_LIVE, loadCosts, loadOrders } from '../service.ts';
import { applyDesired, reconcileOpening, reconcileOrders } from '../reconcile.ts';
import { reconcileCosts } from '../costs.ts';
import { desiredCommissionEntries } from '../commission.ts';
import { reconcileBankRows } from '../bank/posting.ts';
import { accountRef } from '../bankPostings.ts';
import { labeller } from '../bank/accountLabel.ts';
import { HttpError } from '../bank/service.ts';
import { type TallyIndex, type TallyMonth, syncTally } from '../tally.ts';
import { EMPTY_OPENING } from '../opening.ts';
import { chargeDifference, orderDay, taxFillCents } from '../orderPostings.ts';
import { postEntry } from '../ledger.ts';
import { type ScheduleC, scheduleC } from '../scheduleC.ts';
import { type InventoryReport, inventoryOnHand } from '../inventory.ts';
import { loadEvidence, loadGoLives, loadStamps } from '../eventEvidence.ts';
import { newestSnapshot } from '../yearEnd/service.ts';
import { PART_PAID_NOTE, UNSENT_NOTE } from '../yearEnd/snapshot.ts';
import { loadMarks } from '../start/marks.ts';
import { confirmedOpening } from '../start/confirm.ts';
import { laDay } from '../dates.ts';
import { cents, fmtCents } from '../money.ts';
import type { LedgerLineRow } from '../types.ts';
import { ShadowStore } from './shadowStore.ts';
import {
  type Coverage, type InventoryAnswer, type Question, type Unexplained, type YearBankRow, type YearEndState,
  NO_ANSWER, TAX_YEAR, YEAR_END, YEAR_START, coverage, unexplainedRows, yearEvents,
} from './view.ts';
import { type AccountantItem, accountantList } from './accountant.ts';
import { type SalesTaxReport, type TaxOrder, salesTaxReport } from './salesTax.ts';

const ANSWER_KEY = `accounting.view${TAX_YEAR}.startInventory`;

export async function readAnswer(userId: number): Promise<InventoryAnswer> {
  const v = (await getSetting(userId, ANSWER_KEY))?.value;
  if (!v) return NO_ANSWER;
  try { return { ...NO_ANSWER, ...JSON.parse(v) }; } catch { return NO_ANSWER; }
}
/** null clears an answer: the question is open again. */
export async function saveAnswer(userId: number, b: { startCents?: unknown; untrackedLeftCents?: unknown }): Promise<InventoryAnswer> {
  const amount = (v: unknown) => {
    if (v == null) return null;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new HttpError(400, 'amounts must be whole cents, 0 or more');
    return v;
  };
  const a = { startCents: amount(b.startCents), untrackedLeftCents: amount(b.untrackedLeftCents) };
  await upsertSetting(userId, ANSWER_KEY, JSON.stringify(a));
  return a;
}

// The ledger service answers slowly; its months do not change by the minute.
const tallyCache = new Map<string, { at: number; body: string }>();
const TALLY_TTL_MS = 10 * 60 * 1000;
const cachedFetch: typeof fetch = async (input, init) => {
  const url = String(input), hit = tallyCache.get(url);
  if (hit && Date.now() - hit.at < TALLY_TTL_MS) return new Response(hit.body, { headers: { 'Content-Type': 'application/json' } });
  const r = await fetch(input, init);
  if (!r.ok) return r;
  const body = await r.text();
  tallyCache.set(url, { at: Date.now(), body });
  return new Response(body, { headers: { 'Content-Type': 'application/json' } });
};

export type TieDifference = { orderId: number; label: string; viewCents: number; otherCents: number };
export type TieCheck = { name: string; viewCents: number; otherCents: number; differences: TieDifference[] };

export type YearView = {
  year: number; asOf: string; computedAt: string;
  resell: ScheduleC; darkbloom: ScheduleC;
  inventory: Omit<InventoryReport, 'lots'> & { lots: (InventoryReport['lots'][number] & { label: string })[] };
  startInventory: { answer: InventoryAnswer; trackedCents: number; untrackedCents: number | null };
  ties: TieCheck[];
  unexplained: Unexplained[]; coverage: Coverage[]; ignoredRows: number; ignoredCents: number;
  questions: Question[];
  accountant: AccountantItem[];
  salesTax: SalesTaxReport;
  errors: string[];
  lines: LedgerLineRow[];
};

export type ViewOpts = { now?: Date; fetchFn?: typeof fetch; ledgerUrl?: string };

export async function buildYearView(userId: number, opts: ViewOpts = {}): Promise<YearView> {
  const now = opts.now ?? new Date();
  const [allOrders, meta, evidence, goLives, marks, costsAll, commissionsAll, banks, cards, loans, buyers, accounts, answer, snap, owner, bankRows, personalLinks] = await Promise.all([
    loadOrders(userId, { charges: true }),
    prisma.order.findMany({ where: { userId }, select: { id: true, platform: true, orderNumber: true, itemDescription: true, orderDate: true, shippingAddress: true, taxAmount: true, subtotalAmount: true, cost: true, buyerId: true, salePrice: true, paidBy: true, cancelled: true, ignoredByRule: true, blockedAddressPattern: true, darkbloomCategory: true, giftCards: { select: { id: true } }, returns: { select: { status: true } } } }),
    loadEvidence(userId), loadGoLives(userId), loadMarks(userId), loadCosts(userId),
    prisma.orderCommission.findMany({ where: { userId }, select: { id: true, orderId: true, amountCents: true, payee: true, date: true } }),
    prisma.bankAccount.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.creditCard.findMany({ where: { userId }, orderBy: { id: 'asc' } }),
    prisma.loan.findMany({ where: { userId }, include: { entries: true } }),
    prisma.buyer.findMany({ where: { orders: { some: { userId } } }, select: { id: true, name: true } }),
    new PrismaStore().listAccounts(userId), readAnswer(userId), newestSnapshot(userId, YEAR_END), isOwner(userId),
    prisma.bankTransaction.findMany({ where: { userId, postedDate: { gte: YEAR_START, lte: YEAR_END } }, include: { links: { select: { kind: true, amountCents: true, note: true } } } }),
    prisma.bankMatch.findMany({ where: { userId, kind: 'personal', refId: { gt: 0 } }, select: { refId: true } }),
  ]);
  const orders = allOrders.filter(o => orderDay(o) <= YEAR_END);
  const metaById = new Map(meta.map(m => [m.id, m]));
  const label = (id: number) => { const m = metaById.get(id); return m ? [m.platform, m.orderNumber, m.itemDescription].filter(Boolean).join(' ') : `Order #${id}`; };
  const fake = { cost: marks.madeUp('cost'), bank: marks.madeUp('bank'), loan: marks.madeUp('loan'), commission: marks.madeUp('commission') };

  const store = new ShadowStore();
  store.seedAccounts(accounts);
  for (const c of cards) store.names[`card:${c.id}`] = c.name;
  for (const l of loans) store.names[`loan:${l.id}`] = l.name;
  for (const b of buyers) store.names[`buyer:${b.id}`] = b.name;

  // Rows that say "part paid" or "unsent cards" belong to orders whose sale and payment did happen by year end.
  const held = snap ? [...snap.payload.goods, ...snap.payload.giftCards.filter(r => !r.note.startsWith(UNSENT_NOTE))].map(r => r.orderId) : [];
  const yearEnd: YearEndState | null = snap ? { held: new Set(held), owed: new Set(snap.payload.owed.filter(r => !r.note.startsWith(PART_PAID_NOTE)).map(r => r.orderId)) } : null;
  const { events, estimated, conflicts } = yearEvents(orders, { stamps: await loadStamps(orders.map(o => o.id)), evidence, goLives, now, yearEnd });
  for (const [id, m] of events) for (const [e, d] of m) await store.stampEvent(id, e, d);

  const errors: string[] = [];
  const goLive = YEAR_START;
  const opening = await reconcileOpening(store, userId, orders, EMPTY_OPENING, { goLive, now });
  errors.push(...opening.errors);
  // The owner's answer about January 1: the part no order covers goes in as stock, and leaves as cost of goods except what was left.
  const tracked = opening.inventoryCents;
  const untracked = answer.startCents == null ? null : answer.startCents - tracked;
  if (untracked != null && untracked > 0) {
    await postEntry(store, userId, { date: `${TAX_YEAR - 1}-12-31`, memo: 'Stock on January 1 that no order covers (your answer)', source: 'manual', sourceKey: 'answer:start', contentHash: 'answer', lines: [{ account: 'inventory_goods', amountCents: untracked, business: 'resell' }, { account: 'opening_balance_equity', amountCents: -untracked, business: 'shared' }] });
    if (answer.untrackedLeftCents != null) {
      const used = untracked - answer.untrackedLeftCents;
      if (used > 0) await postEntry(store, userId, { date: YEAR_END, memo: 'January 1 stock no order covers, no longer there on December 31 (your answer)', source: 'manual', sourceKey: 'answer:used', contentHash: 'answer', lines: [{ account: 'cogs_goods', amountCents: used, business: 'resell' }, { account: 'inventory_goods', amountCents: -used, business: 'resell' }] });
    }
  }
  errors.push(...(await reconcileOrders(store, userId, orders, { goLive, now })).errors);
  const costs = costsAll.filter(c => !fake.cost.has(c.id));
  errors.push(...(await reconcileCosts(store, userId, costs, now, goLive)).errors);
  const commissions = commissionsAll.filter(c => !fake.commission.has(c.id));
  errors.push(...(await applyDesired(store, userId, desiredCommissionEntries(commissions, goLive), { prefix: 'commission:' }, now)).errors);
  errors.push(...(await reconcileBankRows(userId, goLive, now, { store, skipAccounts: fake.bank })).errors);

  // Darkbloom months: the owner's books only, like the live tally.
  const months: TallyMonth[] = [];
  let index: TallyIndex['months'] | null = null;
  const base = opts.ledgerUrl ?? process.env.BLOOM_LEDGER_URL;
  if (owner && base) {
    const get = opts.fetchFn ?? cachedFetch;
    const only: typeof fetch = async (input, init) => {
      const r = await get(input, init);
      if (!r.ok || !String(input).endsWith('/v1/tally/months')) return r;
      const j = (await r.json()) as TallyIndex;
      index = (Array.isArray(j?.months) ? j.months : []).filter(m => m.month >= `${TAX_YEAR}-01` && m.month <= `${TAX_YEAR}-12`);
      return Response.json({ ...j, months: index });
    };
    const r = await syncTally(store, { get: async () => null, save: async (_u, row) => { months.push(JSON.parse(row.payload)); } }, userId, { baseUrl: base, goLive, now, fetchFn: only });
    if (!('disabled' in r)) errors.push(...r.errors.map(e => `Darkbloom ${e}`));
  }

  const lines = (await store.ledgerLines(userId)).filter(l => l.date <= YEAR_END);
  const inv = inventoryOnHand(lines, YEAR_END, new Map(orders.map(o => [o.id, orderDay(o)])));
  const resell = scheduleC(lines, TAX_YEAR, 'resell'), darkbloom = scheduleC(lines, TAX_YEAR, 'darkbloom');

  // Bank rows.
  const name = labeller(cards);
  const shown = banks.filter(b => !b.hidden && !fake.bank.has(b.id));
  const byAcct = new Map(shown.map(b => [b.id, b]));
  const rows: YearBankRow[] = bankRows.filter(r => byAcct.has(r.bankAccountId)).map(r => ({
    id: r.id, accountId: r.bankAccountId, accountName: name(byAcct.get(r.bankAccountId)!), mapped: accountRef(byAcct.get(r.bankAccountId)!) != null,
    postedDate: r.postedDate, amountCents: r.amountCents, description: r.description, pending: r.pending, matchStatus: r.matchStatus, links: r.links,
  }));
  const unexplained = unexplainedRows(rows);
  const ignored = rows.filter(r => r.matchStatus === 'ignored');
  const cover = coverage(shown.map(b => ({ id: b.id, name: name(b), closedOn: b.closedOn })), rows, unexplained);

  // Does the end of 2026 agree with the frozen record and with the start of 2027?
  const ties: TieCheck[] = [];
  const lots = new Map(inv.lots.map(l => [l.orderId, l.valueCents]));
  const compare = (title: string, other: Map<number, number>) => {
    const differences: TieDifference[] = [];
    for (const id of new Set([...[...lots.keys()].filter((x): x is number => x != null), ...other.keys()])) {
      const a = lots.get(id) ?? 0, b = other.get(id) ?? 0;
      if (a !== b) differences.push({ orderId: id, label: label(id), viewCents: a, otherCents: b });
    }
    ties.push({ name: title, viewCents: inv.totalCents, otherCents: [...other.values()].reduce((s, x) => s + x, 0), differences: differences.sort((a, b) => Math.abs(b.viewCents - b.otherCents) - Math.abs(a.viewCents - a.otherCents)) });
  };
  if (snap) {
    const m = new Map<number, number>();
    for (const r of [...snap.payload.goods, ...snap.payload.giftCards]) m.set(r.orderId, (m.get(r.orderId) ?? 0) + r.cents);
    compare(`Year-end snapshot ${snap.id}`, m);
  }
  const confirmed = await confirmedOpening(userId);
  if (confirmed) {
    const m = new Map<number, number>();
    const own = await prisma.journalLine.findMany({ where: { entryId: confirmed.entryId, entry: { userId }, orderId: { not: null }, account: { systemKey: { in: ['inventory_goods', 'inventory_giftcards'] } } }, select: { orderId: true, amountCents: true } });
    for (const l of own) m.set(l.orderId!, (m.get(l.orderId!) ?? 0) + l.amountCents);
    compare(`Opening balance of ${DEFAULT_GO_LIVE}`, m);
  }

  // Sales tax.
  const personal = new Set(personalLinks.map(l => l.refId));
  const taxOrders: TaxOrder[] = meta.map(m => ({
    id: m.id, store: m.platform, day: dayOf(m.orderDate), address: m.shippingAddress, taxAmount: m.taxAmount, subtotalAmount: m.subtotalAmount, cost: m.cost,
    hasGroup: m.buyerId != null, sold: m.salePrice != null, paidByPerson: !!m.paidBy, cancelled: m.cancelled, giftCards: m.giftCards.length > 0, returned: m.returns.some(r => r.status === 'refunded'),
    darkbloom: m.darkbloomCategory != null, personal: m.ignoredByRule || m.blockedAddressPattern != null || personal.has(m.id),
  }));
  const salesTax = salesTaxReport(taxOrders, TAX_YEAR);

  // Questions.
  const q: Question[] = [];
  const s = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  if (answer.startCents == null) q.push({ key: 'start', label: `What did you have in stock on January 1, ${TAX_YEAR}, at cost?`, detail: `Orders in the app from before ${TAX_YEAR} account for ${fmtCents(tracked)}. Whether there was more is not known, so inventory at the start of the year (line 35) is not final. If there was more, cost of goods sold is too low and profit too high.` });
  else if (untracked! < 0) q.push({ key: 'start_low', label: 'Your January 1 stock is less than the orders show', detail: `You entered ${fmtCents(answer.startCents)}; orders from before ${TAX_YEAR} account for ${fmtCents(tracked)}. The orders' figure is used.` });
  else if (untracked! > 0 && answer.untrackedLeftCents == null) q.push({ key: 'start_left', label: 'How much of the older stock was still there on December 31?', detail: `${fmtCents(untracked!)} of your January 1 stock has no order in the app. All of it is counted as still on hand until you say what was left.` });
  else if (untracked! >= 0 && (answer.untrackedLeftCents ?? 0) > untracked!) q.push({ key: 'start_over', label: 'More older stock left than there was', detail: `You entered ${fmtCents(answer.untrackedLeftCents!)} left; only ${fmtCents(untracked!)} has no order. It is all counted as still on hand.` });
  const oldSold = orders.filter(o => orderDay(o) < YEAR_START && (estimated.get(o.id) ?? []).some(e => e === 'sold')).length;
  if (oldSold) q.push({ key: 'old_sold', label: `${s(oldSold, 'order')} from before ${TAX_YEAR} sold on an unknown day`, detail: `Counted as sold before ${TAX_YEAR}. A sale that really happened in ${TAX_YEAR} is missing from these figures.` });
  const byId = new Map(orders.map(o => [o.id, o]));
  const late = [...estimated].filter(([id]) => orderDay(byId.get(id)!) >= YEAR_START);
  if (late.length) q.push({ key: 'estimated', label: `${s(late.length, 'order')} with a sale, payment, loss or refund on an unknown day`, detail: `Booked on the order's own day.${snap ? '' : ` There is no year-end snapshot for ${YEAR_END}, so one that really happened after year end is counted in ${TAX_YEAR}.`}` });
  if (conflicts.length) q.push({ key: 'conflicts', label: `${s(conflicts.length, 'event')} the year-end snapshot did not know about`, detail: `The data now dates them in ${TAX_YEAR}, but the snapshot still had the goods or the money owed. Orders ${conflicts.slice(0, 20).map(c => `#${c.orderId}`).join(', ')}.` });
  const byKind = (kind: 'cost' | 'bank' | 'commission' | 'loan', ids: number[]) => ids.filter(id => marks.of(kind, id) == null).length;
  const yearCosts = costs.filter(c => !c.voidedAt && c.date >= YEAR_START && c.date <= YEAR_END);
  const unmarked = [
    [byKind('cost', yearCosts.map(c => c.id)), 'cost'], [byKind('bank', shown.map(b => b.id)), 'bank account'],
    [byKind('commission', commissions.filter(c => c.date >= YEAR_START && c.date <= YEAR_END).map(c => c.id)), 'commission'], [byKind('loan', loans.filter(l => !fake.loan.has(l.id)).map(l => l.id)), 'loan'],
  ] as const;
  if (unmarked.some(([n]) => n)) q.push({ key: 'unconfirmed', label: 'Not confirmed as real', detail: `${unmarked.filter(([n]) => n).map(([n, w]) => s(n, w)).join(', ')}. They are counted here. Mark each one real or made up on the Start for real tab.` });
  if (unexplained.length) q.push({ key: 'bank', label: `${s(unexplained.length, 'bank row')} of ${TAX_YEAR} not explained`, detail: 'A business cost among them is missing from these figures. They are listed below.' });
  for (const c of cover.filter(x => x.gap)) q.push({ key: `gap:${c.accountId}`, label: `${c.name}: ${c.gap}`, detail: 'Costs and payments in the missing part of the year are not in these figures. Import a file for it.' });
  const fed = new Set(shown.map(b => b.creditCardId));
  const unfed = cards.filter(c => !c.retiredAt && !fed.has(c.id));
  if (unfed.length) q.push({ key: 'unfed', label: `${s(unfed.length, 'card')} with no bank feed or file: ${unfed.map(c => c.name).join(', ')}`, detail: 'Nothing bought on them except orders and typed costs is in these figures.' });
  const counted = orders.filter(o => !o.cancelled && !o.ignoredByRule);
  const noCost = counted.filter(o => cents(o.cost) === 0).length;
  if (noCost) q.push({ key: 'nocost', label: `${s(noCost, 'order')} with no purchase price`, detail: 'Their cost of goods counts as zero.' });
  const mine = counted.filter(o => orderDay(o) >= YEAR_START);
  const off = mine.filter(o => chargeDifference(o)).length;
  if (off) q.push({ key: 'charge', label: `${s(off, 'order')} where the card was charged a different amount than the order says`, detail: 'The order amount is used.' });
  const personalIn = counted.filter(o => personal.has(o.id));
  if (personalIn.length) q.push({ key: 'personal', label: `${s(personalIn.length, 'order')} linked to a personal bank row but not ignored`, detail: `Counted as reselling stock. Ignore them on the Orders page if they were personal: ${personalIn.slice(0, 20).map(o => `#${o.id}`).join(', ')}.` });
  const open = index as TallyIndex['months'] | null;
  if (owner && !base) q.push({ key: 'dark', label: 'Darkbloom months are not connected', detail: 'The Darkbloom worksheet holds only what costs and bank rows say.' });
  if (open?.some(m => !m.final)) q.push({ key: 'dark_open', label: `Darkbloom ${open.filter(m => !m.final).map(m => m.month).join(', ')} not final`, detail: 'A month counts once the ledger closes it.' });
  if (laDay(now) <= YEAR_END) q.push({ key: 'early', label: `${TAX_YEAR} is not over`, detail: `These figures run through ${laDay(now)}.` });

  const accountant = accountantList({
    lines, tally: months, owner, yearCosts: yearCosts.map(c => ({ category: c.category, amountCents: c.amountCents, businessPct: c.businessPct })),
    darkbloomHardwareCents: meta.filter(m => m.darkbloomCategory === 'hardware' && !m.cancelled && dayOf(m.orderDate).startsWith(`${TAX_YEAR}-`)).reduce((t, m) => t + cents(m.cost), 0),
    cashbackCents: mine.reduce((t, o) => t + cents(o.cashbackAmount) + cents(o.portalCashback) + cents(o.amexOfferDollars), 0),
    costcoRewardCents: mine.reduce((t, o) => t + cents(o.memberReward), 0),
    salesTax, taxFilledCents: mine.reduce((t, o) => { const f = taxFillCents(o); return t + (f == null ? 0 : f - cents((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0))); }, 0),
    loanCostCents: sumLoanCostCents(loans.filter(l => !fake.loan.has(l.id)), new Date(`${YEAR_START}T00:00:00`), new Date(`${YEAR_END}T23:59:59`), now).totalCents,
    commissions: commissions.filter(c => c.date >= YEAR_START && c.date <= YEAR_END).map(c => ({ payee: c.payee, amountCents: c.amountCents })),
    owedNotReceived: snap ? { cents: snap.payload.totals.owedNotReceived, orders: snap.payload.owed.filter(r => r.groupHas !== 'yes').length } : null,
    startUnknown: answer.startCents == null,
  });

  return {
    year: TAX_YEAR, asOf: YEAR_END, computedAt: now.toISOString(), resell, darkbloom,
    inventory: { ...inv, lots: inv.lots.map(l => ({ ...l, label: l.orderId != null ? label(l.orderId) : 'January 1 stock no order covers' })) },
    startInventory: { answer, trackedCents: tracked, untrackedCents: untracked },
    ties, unexplained, coverage: cover, ignoredRows: ignored.length, ignoredCents: ignored.reduce((t, r) => t + Math.abs(r.amountCents), 0),
    questions: q, accountant, salesTax, errors, lines,
  };
}
