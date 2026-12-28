// Reads one person's facts for the Buy today page. EVERY query here is limited to `uid`, except two that read a household
// member's orders and cancels for store limits, and only when both people marked each other. Those two never select a cost,
// a card, a group, an address or an order number. The page checks (checkDb.ts) are public product pages, shared by everyone.
import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { bfmrCandidates, bgCandidates, bigskyCandidates, itemFits } from '@/lib/commitmentMatch';
import { orderAsins } from '@/lib/commitmentMatchIds';
import { COSTCO_REWARD_RATE_KEY, parseRewardRate } from '@/lib/costcoReward';
import { directLink, knownDirect } from '@/lib/linkResolve';
import { loadOwedByGroup } from '@/lib/owedByGroupDb';
import type { GroupId } from '@/lib/crossGroup';
import type { CancelledBy } from '@/lib/cancelBy';
import { BFMR_PRICE_SCHEDULE_KEY } from '@/lib/dealPriceHistoryDb';
import { applyChecks, freshCheck } from './check.ts';
import { checkingCount, loadChecks } from './checkDb.ts';
import { groupDealsFor, type GroupDeals, type GroupState } from './deals.ts';
import { groupHistory, groupOfBuyer, usualTax, type PaidOrder } from './history.ts';
import { CANCEL_MEMORY_DAYS, STORE_CANCEL_WINDOW_DAYS, type PastCancel, type PastOrder } from './limits.ts';
import { BUY_TODAY_KEY, cleanPrefs, GROUPS, guessCardStores, householdOf, parsePrefs, withStoreDefaults, type BuyTodayPrefs, type CapPeriod } from './prefs.ts';
import { planBuys, type CardIn, type DealIn, type Plan } from './plan.ts';
import { KNOWN_STORES, storeInfo, storeKey } from './stores.ts';

const DAY_MS = 86_400_000;
const ago = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);
/** One billing cycle and a few days: about what is still on a card that is paid in full each month. An estimate. */
const CARD_CYCLE_DAYS = 35;

async function allPrefs(): Promise<Map<number, BuyTodayPrefs>> {
  const rows = await prisma.setting.findMany({ where: { key: BUY_TODAY_KEY, userId: { not: null } }, select: { userId: true, value: true } });
  return new Map(rows.map(r => [r.userId!, parsePrefs(r.value)]));
}

async function orderedStores(uid: number, now: Date): Promise<string[]> {
  const rows = await prisma.order.findMany({ where: { userId: uid, orderDate: { gte: ago(now, 365) } }, distinct: ['platform'], select: { platform: true } });
  return rows.map(r => r.platform);
}

const myCards = (uid: number) => prisma.creditCard.findMany({
  where: { userId: uid, retiredAt: null }, orderBy: { id: 'asc' },
  select: {
    id: true, name: true, last4: true, milesProgram: true, rewardsRate: true, basePointsPerDollar: true,
    rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } },
    merchantRates: { select: { merchant: true, pointsPerDollar: true } },
  },
});

/** First day of the current month, quarter and year in Los Angeles. */
export function periodStarts(now: Date): Record<CapPeriod, Date> {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).split('-').map(Number);
  const first = (month: number) => new Date(Date.UTC(y, month - 1, 1)); // order dates are stored as the day at 00:00 UTC
  return { month: first(m), quarter: first(Math.floor((m - 1) / 3) * 3 + 1), year: first(1) };
}

async function cardsWithSpend(uid: number, now: Date): Promise<CardIn[]> {
  const cards = await myCards(uid);
  const starts = periodStarts(now);
  const cycle = ago(now, CARD_CYCLE_DAYS);
  const orders = await prisma.order.findMany({
    where: { userId: uid, cardId: { in: cards.map(c => c.id) }, cancelled: false, orderDate: { gte: starts.year < cycle ? starts.year : cycle } },
    select: { cardId: true, platform: true, orderDate: true, cost: true, shippingCost: true, insuranceCost: true, returnedCost: true },
  });
  const by = new Map<number, CardIn>(cards.map(c => [c.id, { ...c, recentSpend: 0, periodSpend: { month: {}, quarter: {}, year: {} } }]));
  for (const o of orders) {
    const c = by.get(o.cardId!)!;
    const spent = o.cost + o.shippingCost + o.insuranceCost - o.returnedCost;
    if (o.orderDate >= cycle) c.recentSpend += spent;
    for (const p of ['month', 'quarter', 'year'] as const) if (o.orderDate >= starts[p]) { const k = storeKey(o.platform); c.periodSpend[p][k] = (c.periodSpend[p][k] ?? 0) + spent; }
  }
  return [...by.values()];
}

/** Orders that count against a store's limits: `people` is this person and their confirmed household. */
async function limitOrders(people: number[], now: Date): Promise<PastOrder[]> {
  const since = ago(now, 16); // the longest rule is 14 days, plus a day for a date-only order
  const rows = await prisma.order.findMany({
    where: { userId: { in: people }, cancelled: false, OR: [{ orderDate: { gte: since } }, { orderedAt: { gte: since } }, { egiftDeliveredAt: { gte: since } }] },
    select: { platform: true, itemDescription: true, orderDate: true, orderedAt: true, egiftDeliveredAt: true, packages: { where: { itemsKnown: true }, select: { itemsJson: true } } },
  });
  return rows.map(o => {
    const titles = o.packages.flatMap(p => {
      try { const l: unknown = JSON.parse(p.itemsJson); return Array.isArray(l) ? l.map(i => (i as { title?: unknown } | null)?.title).filter((t): t is string => typeof t === 'string') : []; } catch { return []; }
    });
    return {
      platform: o.platform, titles: [...(o.itemDescription ? [o.itemDescription] : []), ...titles],
      asins: orderAsins(o.packages.map(p => p.itemsJson)).map(a => a.replace(/^asin:/, '')),
      at: o.orderedAt ?? o.orderDate, exact: o.orderedAt != null, egiftAt: o.egiftDeliveredAt,
    };
  });
}

async function limitCancels(uid: number, people: number[], now: Date): Promise<PastCancel[]> {
  const since = ago(now, CANCEL_MEMORY_DAYS + STORE_CANCEL_WINDOW_DAYS);
  const logged = await prisma.orderCancel.findMany({ where: { userId: { in: people }, cancelledAt: { gte: since } }, select: { userId: true, orderId: true, platform: true, item: true, units: true, by: true, cancelledAt: true } });
  // Cancelled before the app kept a record: only the order's own day is known, and not who cancelled.
  const old = await prisma.order.findMany({ where: { userId: { in: people }, cancelled: true, orderDate: { gte: since } }, select: { id: true, userId: true, platform: true, itemDescription: true, orderedAt: true, orderDate: true } });
  const known = new Set((await prisma.orderCancel.findMany({ where: { orderId: { in: old.map(o => o.id) } }, select: { orderId: true } })).map(c => c.orderId));
  return [
    ...logged.map(c => ({ orderId: c.orderId, platform: c.platform, item: c.item, units: c.units, by: c.by as CancelledBy, at: c.cancelledAt, exact: true, mine: c.userId === uid })),
    ...old.filter(o => !known.has(o.id)).map(o => ({ orderId: o.id, platform: o.platform, item: o.itemDescription, units: null, by: 'unknown' as const, at: o.orderedAt ?? o.orderDate, exact: false, mine: o.userId === uid })),
  ];
}

const sum = (l: { quantity: number }[]) => l.reduce((n, x) => n + x.quantity, 0);

/** Adds the units this person reserved and has not bought yet to the deals, and a deal for a reservation whose deal is no longer listed. */
async function withReservations(uid: number, listed: readonly DealIn[], states: readonly GroupState[], now: Date): Promise<{ deals: DealIn[]; bigsky: GroupState }> {
  const [bfmr, bg, sky, cookie, dead] = await Promise.all([
    prisma.bfmrReservation.findMany({ where: { userId: uid, status: 'reserved' }, select: { id: true, itemName: true, dealTitle: true, qty: true, status: true, totalPayout: true, orderLinks: { select: { quantity: true } } } }),
    prisma.buyingGroupCommitment.findMany({ where: { userId: uid }, select: { id: true, dealId: true, dealTitle: true, count: true, status: true, expiryDay: true, createdDt: true, price: true, commission: true, orderLinks: { select: { quantity: true } } } }),
    prisma.bigSkyCommitment.findMany({ where: { userId: uid }, select: { id: true, dealId: true, itemUpc: true, itemName: true, commitmentAmount: true, fulfilled: true, status: true, dealExpiration: true, dealCreated: true, creationDate: true, dealPrice: true, orderLinks: { select: { quantity: true } } } }),
    getSetting(uid, 'bigsky_cookie'), getSetting(uid, 'bigsky_needs_login'),
  ]);
  const on = (g: GroupId) => states.some(s => s.group === g && s.state === 'on');
  const deals = listed.map(d => ({ ...d }));
  const extra = (group: GroupId, id: string, title: string, payout: number, openUnits: number, more: Partial<DealIn>): DealIn => ({
    group, id, title, upcs: [], models: [], asins: [], payout, offers: [], mustReserve: true, closed: true, openUnits, limit: null, expires: null, href: '/', ...more,
  });

  if (on('bfmr')) {
    const rows = new Map(bfmr.map(r => [r.id, r]));
    for (const c of bfmrCandidates(bfmr.map(r => ({ ...r, linkCount: r.orderLinks.length, linkedQty: sum(r.orderLinks) })))) {
      const r = rows.get(c.id)!;
      const title = (r.dealTitle ?? '').trim().toLowerCase();
      const of = deals.filter(d => d.group === 'bfmr');
      const d = of.find(x => title && x.title.trim().toLowerCase() === title) ?? of.find(x => itemFits(c.name, x.title));
      if (d) d.openUnits += c.remaining;
      else if (r.totalPayout && r.qty > 0) deals.push(extra('bfmr', `reservation-${r.id}`, c.name, Math.round(r.totalPayout / r.qty * 100) / 100, c.remaining, { href: '/bfmr' }));
    }
  }
  if (on('bg')) {
    const rows = new Map(bg.map(r => [r.id, r]));
    for (const c of bgCandidates(bg.map(r => ({ ...r, assignedQty: sum(r.orderLinks) })), now.getTime())) {
      const r = rows.get(c.id)!;
      const d = deals.find(x => x.group === 'bg' && x.id === r.dealId);
      if (d) { d.openUnits += c.remaining; if (r.expiryDay && (!d.expires || r.expiryDay < d.expires)) d.expires = r.expiryDay; }
      else deals.push(extra('bg', r.dealId, r.dealTitle, Math.round((r.price + r.commission) * 100) / 100, c.remaining, { expires: r.expiryDay, href: '/buyinggroup' }));
    }
  }
  const skyOn = !!cookie?.value?.trim() && dead?.value !== 'dead';
  if (skyOn) {
    const rows = new Map(sky.map(r => [r.id, r]));
    for (const c of bigskyCandidates(sky.map(r => ({ ...r, plannedQty: sum(r.orderLinks) })), now.getTime())) {
      const r = rows.get(c.id)!;
      // Two commitments on one deal are one line.
      const d = deals.find(x => x.group === 'bigsky' && x.id === r.dealId && x.payout === r.dealPrice);
      if (d) d.openUnits += c.remaining;
      else deals.push(extra('bigsky', deals.some(x => x.group === 'bigsky' && x.id === r.dealId) ? `${r.dealId}-${r.id}` : r.dealId, r.itemName, r.dealPrice, c.remaining, { upcs: [r.itemUpc], models: [r.itemUpc], expires: r.dealExpiration, href: '/bigsky' }));
    }
  }
  return { deals, bigsky: { group: 'bigsky', state: skyOn ? 'on' : cookie?.value?.trim() ? 'failed' : 'off', text: skyOn ? 'BigSky: only items you already committed to' : cookie?.value?.trim() ? 'BigSky needs you to sign in again in Settings' : 'No BigSky sign-in saved' } };
}

async function paidOrders(uid: number, now: Date) {
  const rows = await prisma.order.findMany({
    where: { userId: uid, cancelled: false, lost: false, orderDate: { gte: ago(now, 365) }, buyerId: { not: null } },
    select: {
      platform: true, orderDate: true, orderedAt: true, bgPaidAt: true, bgPayoutDay: true, bgShortPaid: true, taxAmount: true, subtotalAmount: true,
      buyer: { select: { name: true } }, bfmrLinks: { select: { reservation: { select: { datePaid: true } } } },
    },
  });
  const paid: PaidOrder[] = [];
  const tax: { store: string; subtotal: number | null; tax: number | null }[] = [];
  for (const o of rows) {
    const group = groupOfBuyer(o.buyer?.name);
    if (!group) continue;
    tax.push({ store: storeKey(o.platform), subtotal: o.subtotalAmount, tax: o.taxAmount });
    let paidAt: Date | null = null;
    if (group === 'bg') paidAt = o.bgPayoutDay ? new Date(`${o.bgPayoutDay}T12:00:00Z`) : o.bgPaidAt;
    // A BFMR order is paid once every part of it is.
    else if (group === 'bfmr' && o.bfmrLinks.length && o.bfmrLinks.every(l => l.reservation.datePaid)) paidAt = new Date(Math.max(...o.bfmrLinks.map(l => l.reservation.datePaid!.getTime())));
    paid.push({ group, orderedAt: o.orderedAt ?? o.orderDate, paidAt, short: group === 'bg' && paidAt ? o.bgShortPaid ?? 0 : null });
  }
  return { paid, tax };
}

/** `checking`: store pages the browser extension is still reading. */
export type BuyToday = Plan & { asOf: number | null; pending: boolean; checking: number; groups: GroupState[]; settingsSaved: boolean; household: string[] };

export async function loadBuyToday(uid: number, opts: { now?: Date; fresh?: boolean; deals?: GroupDeals | null } = {}): Promise<BuyToday> {
  const now = opts.now ?? new Date();
  const snap = opts.deals !== undefined ? opts.deals : await groupDealsFor(uid, opts.fresh);
  const states = snap?.states ?? [];
  const everyone = await allPrefs();
  const housemates = householdOf(uid, everyone);
  const people = [uid, ...housemates];
  const [stores, cards, orders, cancels, reserved, history, owed, portalRates, ignored, costco, checks, checking, names] = await Promise.all([
    orderedStores(uid, now), cardsWithSpend(uid, now), limitOrders(people, now), limitCancels(uid, people, now),
    withReservations(uid, snap?.deals ?? [], states, now), paidOrders(uid, now), loadOwedByGroup(uid, now),
    prisma.portalRate.findMany(), getSetting(uid, 'ignored_portals'), getSetting(uid, COSTCO_REWARD_RATE_KEY), loadChecks(), checkingCount(now),
    housemates.length ? prisma.user.findMany({ where: { id: { in: housemates } }, select: { name: true } }) : [],
  ]);
  const prefs = withStoreDefaults(everyone.get(uid) ?? parsePrefs(null), stores);
  const owes: Partial<Record<GroupId, number>> = {};
  for (const r of owed.rows) { const g = groupOfBuyer(r.group); if (g) owes[g] = (owes[g] ?? 0) + r.total.amount; }
  let ignoredPortals: string[] = [];
  try { const v: unknown = JSON.parse(ignored?.value ?? '[]'); if (Array.isArray(v)) ignoredPortals = v.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
  const planNow = () => planBuys({
    now, deals: applyChecks(reserved.deals, checks, now, knownDirect), prefs, cards, portalRates, ignoredPortals, orders, cancels, owed: owes,
    history: Object.fromEntries(GROUPS.map(g => [g, groupHistory(history.paid, g)])),
    tax: Object.fromEntries([...new Set(reserved.deals.flatMap(d => d.offers.map(o => storeKey(o.store))))].map(s => [s, usualTax(history.tax, s)])),
    costcoRate: parseRewardRate(costco?.value),
  });
  const linked = (p: Plan) => Promise.all(p.rows.map(async r => ({ ...r, url: await directLink(r.url) })));
  let plan = planNow();
  let rows = await linked(plan);
  // A shortlink's store page is only known once it was looked up, and that page may already be checked.
  if (rows.some(r => r.checkedAt == null && freshCheck(checks, r.url, now))) { plan = planNow(); rows = await linked(plan); }
  return { ...plan, rows, asOf: snap?.at ?? null, pending: snap == null, checking, groups: [...states, reserved.bigsky], settingsSaved: prefs.saved, household: names.map(n => n.name) };
}

// --- settings ---------------------------------------------------------------

export type SettingsView = {
  prefs: BuyTodayPrefs;
  stores: { key: string; name: string; note?: string }[];
  cards: { id: number; name: string; last4: string | null; guessedStores: string[] }[];
  /** Other profiles on this app. state: both = limits are shared; waiting = they have not named this person back; asked = they named this person. */
  people: { id: number; name: string; state: 'none' | 'both' | 'waiting' | 'asked' }[];
  bfmrSchedule: boolean;
};

export async function loadSettings(uid: number, now: Date = new Date()): Promise<SettingsView> {
  const [everyone, ordered, cards, users, sched, snap] = await Promise.all([
    allPrefs(), orderedStores(uid, now), myCards(uid),
    prisma.user.findMany({ where: { id: { not: uid } }, orderBy: { id: 'asc' }, select: { id: true, name: true } }),
    getSetting(uid, BFMR_PRICE_SCHEDULE_KEY), groupDealsFor(uid),
  ]);
  const prefs = withStoreDefaults(everyone.get(uid) ?? parsePrefs(null), ordered);
  const stores = new Map(KNOWN_STORES.map(s => [s.key, { key: s.key, name: s.name, ...(s.note ? { note: s.note } : {}) }]));
  for (const name of [...ordered, ...(snap?.deals ?? []).flatMap(d => d.offers.map(o => o.store))]) { const i = storeInfo(name); if (i.key && !stores.has(i.key)) stores.set(i.key, { key: i.key, name: i.name }); }
  return {
    prefs, stores: [...stores.values()],
    cards: cards.map(c => ({ id: c.id, name: c.name, last4: c.last4, guessedStores: guessCardStores(c.name) })),
    people: users.map(u => {
      const named = prefs.household.includes(u.id), back = everyone.get(u.id)?.household.includes(uid) ?? false;
      return { id: u.id, name: u.name, state: named && back ? 'both' : named ? 'waiting' : back ? 'asked' : 'none' };
    }),
    bfmrSchedule: sched?.value === 'on',
  };
}

export async function saveSettings(uid: number, raw: unknown, bfmrSchedule?: boolean): Promise<void> {
  const [cards, users] = await Promise.all([
    prisma.creditCard.findMany({ where: { userId: uid }, select: { id: true } }),
    prisma.user.findMany({ where: { id: { not: uid } }, select: { id: true } }),
  ]);
  const prefs = { ...cleanPrefs(raw, { cardIds: new Set(cards.map(c => c.id)), userIds: new Set(users.map(u => u.id)) }), saved: true };
  await upsertSetting(uid, BUY_TODAY_KEY, JSON.stringify(prefs));
  if (bfmrSchedule !== undefined) await upsertSetting(uid, BFMR_PRICE_SCHEDULE_KEY, bfmrSchedule ? 'on' : '');
}

/** "I cancelled this myself": the cancel stops counting as a sign of a store limit. False when the order is not this person's or not cancelled. */
export async function markOwnCancel(uid: number, orderId: number): Promise<boolean> {
  const known = await prisma.orderCancel.updateMany({ where: { orderId, userId: uid }, data: { by: 'self' } });
  if (known.count > 0) return true;
  const o = await prisma.order.findFirst({ where: { id: orderId, userId: uid, cancelled: true }, select: { platform: true, itemDescription: true, orderedAt: true, orderDate: true } });
  if (!o) return false;
  await prisma.orderCancel.create({ data: { userId: uid, orderId, platform: o.platform, item: o.itemDescription, by: 'self', source: 'button', cancelledAt: o.orderedAt ?? o.orderDate } });
  return true;
}
