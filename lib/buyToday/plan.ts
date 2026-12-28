// The buy list for one person: which open deals to buy, where, on which card, through which portal and for which group.
// Pure, unit tested. lib/buyToday/load.ts reads the facts (only that person's) and calls planBuys.
//
// Each deal is tried at every store, card and group it could use. Whatever stops a choice is kept as a reason, so an item
// that cannot be bought says why. The best one left is taken, then its cost, payout and order slot count against the next
// pick. One item is one line: a limit is never worked around by splitting an order over stores, cards or people.
import { buildIndex, GROUP_LABEL, normalizeModel, normalizeUpc, type GroupEntry, type GroupId } from '../crossGroup.ts';
import { ratesOn, type RateEntry } from '../cardRates.ts';
import { computeCashback } from '../cashback.ts';
import { COSTCO_REWARD_DEFAULT_RATE, costcoReward } from '../costcoReward.ts';
import { orderPnl } from '../orderPnl.ts';
import { portalOptions, type PortalRateRow } from '../portalPicker.ts';
import { isRateStale, rateAgeDays } from '../portalRefresh.ts';
import { isApple } from '../resetLines.ts';
import { cancelEffect, dayName, limitWait, sameProduct, storePause, walmartUsed, WALMART_ORDERS_PER_DAY, type PastCancel, type PastOrder, type Product } from './limits.ts';
import type { GroupHistory } from './history.ts';
import { cardWorksAt, type BuyTodayPrefs, type CapPeriod } from './prefs.ts';
import { storeInfo, storeKey } from './stores.ts';

const DAY_MS = 86_400_000;
export const MAX_ROWS = 12;
/** A purchase is taken to land on a bill due at least this many days later (the usual grace period). An estimate. */
export const GRACE_DAYS = 25;

/** `checkedAt`: when the store's own page gave this price and stock (check.ts). */
export type Offer = { store: string; url: string; price: number; inStock: boolean | null; checkedAt?: number };
export type DealIn = {
  group: GroupId;
  id: string;
  title: string;
  upcs: string[];
  models: string[];
  asins: string[];
  /** What the group pays per unit. */
  payout: number;
  offers: Offer[];
  /** The group takes only units that were reserved or committed first. */
  mustReserve: boolean;
  /** No new reservations. */
  closed: boolean;
  /** Units this person has reserved there and not bought yet. */
  openUnits: number;
  /** Most units the group takes from one person; null = not given. */
  limit: number | null;
  expires: Date | null;
  href: string;
};
export type CardIn = {
  id: number;
  name: string;
  last4: string | null;
  milesProgram: string | null;
  rewardsRate: number | null;
  basePointsPerDollar: number | null;
  rateHistory: RateEntry[];
  merchantRates: { merchant: string; pointsPerDollar: number }[];
  /** Charged to it lately (one billing cycle), for the credit limit. */
  recentSpend: number;
  /** Spend this period, by store key, for the caps. */
  periodSpend: Record<CapPeriod, Record<string, number>>;
};
export type PlanInput = {
  now: Date;
  deals: DealIn[];
  prefs: BuyTodayPrefs;
  cards: CardIn[];
  portalRates: PortalRateRow[];
  ignoredPortals: string[];
  /** This person's orders plus those of anyone sharing their household, for store limits only. */
  orders: PastOrder[];
  cancels: PastCancel[];
  /** What each group owes this person now. */
  owed: Partial<Record<GroupId, number>>;
  history: Partial<Record<GroupId, GroupHistory>>;
  /** Usual tax share by store key; null or absent = never seen. */
  tax: Record<string, number | null>;
  costcoRate?: number;
};

export type ReasonCode = 'store_paused' | 'item_paused' | 'limit' | 'membership' | 'store_off' | 'no_card' | 'card_limit' | 'group_cap' | 'closed' | 'out_of_stock' | 'below_cost' | 'low_profit' | 'no_link';
export type Reason = { code: ReasonCode; text: string; /** The signed-in person's own cancelled order behind a pause, when they can say they cancelled it. */ cancelOrderId?: number };
export type BuyRow = {
  key: string;
  title: string;
  store: string;
  url: string;
  price: number;
  /** When the store's own page gave this price and stock; null when only the group did. */
  checkedAt: number | null;
  quantity: number;
  card: { id: number; name: string; last4: string | null; back: number; points: number };
  /** `points`: pays points, so `back` is 0 and nothing is counted. */
  portal: { name: string; rate: string; back: number; points: boolean } | null;
  group: GroupId;
  groupName: string;
  groupHref: string;
  payout: number;
  /** Units already reserved with the group that this buys. */
  reserved: number;
  profitEach: number;
  profitTotal: number;
  /** Costco cash on the row: counted like points, not in profit. */
  costcoCash: number;
  cost: number;
  pay: GroupHistory['pay'];
  short: GroupHistory['short'];
  why: string;
  notes: string[];
};
export type BlockedRow = { key: string; title: string; group: GroupId; groupName: string; store: string | null; reasons: Reason[]; /** Profit per unit if it could be bought; null when unknown. */ profitEach: number | null };
export type Plan = { rows: BuyRow[]; more: number; blocked: BlockedRow[]; storePauses: { store: string; text: string }[]; atRisk: { group: GroupId; groupName: string; title: string; units: number; text: string }[]; totalProfit: number; taxUnknown: string[] };

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${(Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))}`;
const dealKey = (d: Pick<DealIn, 'group' | 'id'>) => `${d.group}:${d.id}`;

/** A deal and every group that buys exactly this product. */
export type Exit = DealIn;
type Item = { key: string; title: string; product: Product; choices: { deal: DealIn; exits: Exit[] }[] };

/**
 * Deals for the same product become one item. A deal may be sold to another group only when it names exactly one UPC (or
 * exactly one model number) and the other deal carries it too: with several colours behind one deal, the store link may be
 * for a colour the other group does not take.
 */
export function groupItems(deals: readonly DealIn[]): Item[] {
  const entries = new Map<GroupEntry, DealIn>();
  for (const d of deals) entries.set({ group: d.group, id: d.id, title: d.title, payout: d.payout, upcs: d.upcs, models: d.models, href: d.href }, d);
  const index = buildIndex([...entries.keys()]);
  const byKey = new Map(deals.map(d => [dealKey(d), d]));
  const others = (d: DealIn): DealIn[] => {
    const upcs = new Set(d.upcs.map(normalizeUpc).filter((u): u is string => !!u));
    const models = new Set(d.models.map(normalizeModel).filter((m): m is string => !!m));
    const hits = upcs.size === 1 ? index.byUpc.get([...upcs][0]) : upcs.size === 0 && models.size === 1 ? index.byModel.get([...models][0]) : undefined;
    return (hits ?? []).map(e => byKey.get(`${e.group}:${e.id}`)!).filter(o => o !== d);
  };
  const root = new Map<string, string>(deals.map(d => [dealKey(d), dealKey(d)]));
  const find = (k: string): string => { let x = k; while (root.get(x) !== x) x = root.get(x)!; return x; };
  const links = new Map<DealIn, DealIn[]>();
  for (const d of deals) { const o = others(d); links.set(d, o); for (const x of o) root.set(find(dealKey(x)), find(dealKey(d))); }
  const items = new Map<string, Item>();
  for (const d of deals) {
    const k = find(dealKey(d));
    const it = items.get(k) ?? items.set(k, { key: k, title: d.title, product: { titles: [], asins: [] }, choices: [] }).get(k)!;
    it.product = { titles: [...it.product.titles, d.title], asins: [...new Set([...it.product.asins, ...d.asins])] };
    it.choices.push({ deal: d, exits: [d, ...links.get(d)!] });
  }
  return [...items.values()];
}

/** The day a card bill for something bought now is due: the first due day at least GRACE_DAYS away. */
export function billDue(dueDay: number, now: Date): Date {
  const from = new Date(now.getTime() + GRACE_DAYS * DAY_MS);
  for (let m = 0; m < 3; m++) {
    const last = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + m + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + m, Math.min(dueDay, last), 12));
    if (d >= from) return d;
  }
  return from;
}

type State = {
  walmart: number;
  owed: Partial<Record<GroupId, number>>;
  /** Added by this plan: card id -> dollars, and card id:store -> dollars. */
  card: Map<number, number>;
  cardStore: Map<string, number>;
};

/** Card cashback in dollars, with the part over a spending cap at the lower rate. */
export function cashbackFor(card: CardIn, prefs: BuyTodayPrefs, store: string, cost: number, now: Date, planned: { card: number; store: number } = { card: 0, store: 0 }): number {
  const rate = ratesOn(card, now).rewardsRate ?? 0;
  const cap = (prefs.cards[String(card.id)]?.caps ?? []).filter(c => !c.store || c.store === store).sort((a, b) => Number(!!b.store) - Number(!!a.store))[0];
  if (!cap) return computeCashback(cost, 0, 0, rate);
  const spent = cap.store ? (card.periodSpend[cap.period][store] ?? 0) + planned.store : Object.values(card.periodSpend[cap.period]).reduce((a, b) => a + b, 0) + planned.card;
  const under = Math.min(cost, Math.max(0, cap.amount - spent));
  return r2(computeCashback(under, 0, 0, rate) + computeCashback(cost - under, 0, 0, Math.min(rate, cap.rateAfter)));
}

function pointsFor(card: CardIn, store: string, cost: number, now: Date): number {
  const merchant = card.merchantRates.filter(m => storeKey(m.merchant) === store).map(m => m.pointsPerDollar);
  const per = merchant.length ? Math.max(...merchant) : ratesOn(card, now).basePointsPerDollar ?? 0;
  return Math.round(cost * per);
}

type Choice = {
  offer: Offer; store: string; storeName: string; exit: Exit; deal: DealIn; card: CardIn | null;
  quantity: number; cost: number; cashback: number; points: number; portal: BuyRow['portal']; portalNotes: string[];
  profit: number; costcoCash: number; value: number; reasons: Reason[]; notes: string[];
};

const roomFor = (room: number, each: number) => Math.max(0, Math.floor((room + 1e-9) / each));

export function planBuys(input: PlanInput): Plan {
  const { now, prefs } = input;
  const state: State = { walmart: 0, owed: { ...input.owed }, card: new Map(), cardStore: new Map() };
  const items = groupItems(input.deals);
  const usedSlots = walmartUsed(input.orders, now).length;
  const pauses = new Map<string, ReturnType<typeof storePause>>();
  const pauseOf = (store: string, name: string) => { if (!pauses.has(store)) pauses.set(store, storePause(store, name, input.cancels, now)); return pauses.get(store)!; };
  const waits = new Map<string, { limit: ReturnType<typeof limitWait>; cancel: ReturnType<typeof cancelEffect> }>();
  const waitsOf = (it: Item, store: string, name: string) => {
    const k = `${it.key}|${store}`;
    if (!waits.has(k)) waits.set(k, { limit: limitWait(store, it.product, input.orders, now), cancel: cancelEffect(store, name, it.product, input.cancels, now) });
    return waits.get(k)!;
  };
  const portals = new Map<string, ReturnType<typeof rowPortal>>();
  // The best cash portal with a percent rate, else the best one that pays points. portalPicker's bestPortal would also give
  // a flat or excluded rate, whose worth per item is not known, so it cannot go into a profit.
  function rowPortal(name: string) {
    const list = portalOptions(input.portalRates, { merchant: name, ignored: input.ignoredPortals }).filter(o => !o.excluded && parseFloat(o.rate) > 0);
    const pick = (l: typeof list) => l.find(o => !o.isPoints && /^\s*[\d.]+\s*%?\s*$/.test(o.rate)) ?? l.find(o => o.isPoints);
    const ageOf = (o: (typeof list)[number]) => rateAgeDays(o.ratesAt, now.getTime());
    // Portals change rates daily, so an old rate is named but never counted as profit.
    const best = pick(list.filter(o => !isRateStale(ageOf(o)))) ?? pick(list);
    if (!best) return null;
    const notes: string[] = [];
    const age = ageOf(best), stale = isRateStale(age);
    if (stale) notes.push(`The ${best.portal} rate is ${age} days old, so it is not counted in the profit`);
    if (input.portalRates.some(r => storeKey(r.merchant) === storeKey(name) && r.portal === best.portal && r.category)) notes.push(`${best.portal} pays a different rate for some kinds of goods`);
    return { name: best.portal, rate: best.isPoints ? best.rate.trim() : `${parseFloat(best.rate)}%`, pct: best.isPoints || stale ? 0 : parseFloat(best.rate), points: best.isPoints, notes };
  }
  const portalOf = (store: string, name: string) => { if (!portals.has(store)) portals.set(store, rowPortal(name)); return portals.get(store)!; };

  function choicesFor(it: Item): Choice[] {
    const out: Choice[] = [];
    for (const { deal, exits } of it.choices) for (const offer of deal.offers) {
      const info = storeInfo(offer.store);
      const store = info.key;
      if (!store || !(offer.price > 0)) continue;
      const { limit, cancel } = waitsOf(it, store, info.name);
      const pause = pauseOf(store, info.name);
      const atStore: Reason[] = [];
      if (prefs.stores[store] !== true) atStore.push({ code: 'store_off', text: `${info.name} is not switched on in your settings` });
      if (info.needs === 'costco' && prefs.costco === 'none') atStore.push({ code: 'membership', text: 'No Costco membership in your settings' });
      if (info.needs === 'samsClub' && !prefs.samsClub) atStore.push({ code: 'membership', text: "No Sam's Club membership in your settings" });
      if (pause) atStore.push({ code: 'store_paused', text: pause.text });
      if (cancel.pause) atStore.push({ code: 'item_paused', text: cancel.pause.text, ...(cancel.pause.orderId != null ? { cancelOrderId: cancel.pause.orderId } : {}) });
      if (limit) atStore.push({ code: 'limit', text: limit.text });
      else if (store === 'walmart' && !it.product.titles.some(isApple) && usedSlots + state.walmart >= WALMART_ORDERS_PER_DAY) atStore.push({ code: 'limit', text: `Walmart allows about ${WALMART_ORDERS_PER_DAY} of these orders in 24 hours, and the list above uses them` });
      if (offer.inStock === false) atStore.push({ code: 'out_of_stock', text: `Out of stock at ${info.name}` });
      const taxRate = input.tax[store] ?? 0;
      const unitCost = r2(offer.price * (1 + taxRate));
      const portal = portalOf(store, info.name);
      const usable = input.cards.filter(c => cardWorksAt(c, prefs.cards[String(c.id)], store));
      for (const exit of exits) {
        const reasons = [...atStore];
        const name = GROUP_LABEL_LONG[exit.group];
        const reserved = exit.openUnits;
        if (exit.closed && reserved <= 0) reasons.push({ code: 'closed', text: `${name} is not taking new reservations for this` });
        const groupMax = reserved > 0 ? reserved : exit.limit ?? Infinity;
        if (groupMax <= 0) reasons.push({ code: 'closed', text: `${name} takes no more of these from you` });
        let max = Math.min(prefs.maxUnits, groupMax > 0 ? groupMax : 1, cancel.lower?.units ?? Infinity);
        const cap = prefs.groupCaps[exit.group];
        if (cap != null) {
          const owed = state.owed[exit.group] ?? 0;
          const fit = roomFor(cap - owed, exit.payout);
          if (fit < 1) reasons.push({ code: 'group_cap', text: `${name} would owe you more than your ${usd(cap)} cap (${usd(r2(owed))} owed or planned now)` });
          else max = Math.min(max, fit);
        }
        for (const card of usable.length ? usable : [null]) {
          const mine = [...reasons];
          let quantity = max;
          if (!card) mine.push({ code: 'no_card', text: `No card of yours is set up for ${info.name}` });
          const limitOn = card ? prefs.cards[String(card.id)]?.creditLimit : undefined;
          if (card && limitOn != null) {
            const fit = roomFor(limitOn - card.recentSpend - (state.card.get(card.id) ?? 0), unitCost);
            if (fit < 1) mine.push({ code: 'card_limit', text: `Not enough room left on ${card.name}` });
            else quantity = Math.min(quantity, fit);
          }
          const cost = r2(unitCost * quantity);
          const planned = card ? { card: state.card.get(card.id) ?? 0, store: state.cardStore.get(`${card.id}:${store}`) ?? 0 } : undefined;
          const cashback = card ? cashbackFor(card, prefs, store, cost, now, planned) : 0;
          const portalBack = portal ? r2(offer.price * quantity * portal.pct / 100) : 0;
          const costcoCash = prefs.costco === 'executive' ? costcoReward({ platform: info.name, cost }, input.costcoRate ?? COSTCO_REWARD_DEFAULT_RATE) ?? 0 : 0;
          const pnl = orderPnl({ salePrice: r2(exit.payout * quantity), cost, shippingCost: 0, cashbackAmount: cashback, portalCashback: portalBack, memberReward: costcoCash });
          const profit = r2(pnl.profit);
          const points = card ? pointsFor(card, store, cost, now) : 0;
          if (profit <= 0) mine.push({ code: 'below_cost', text: `Below cost: ${name} pays ${usd(exit.payout)}, and it costs ${usd(r2((cost - pnl.credits) / quantity))} after rewards` });
          else if (profit / quantity < prefs.minProfit) mine.push({ code: 'low_profit', text: `Makes ${usd(r2(profit / quantity))} each, under your ${usd(prefs.minProfit)} minimum` });
          out.push({
            offer, store, storeName: info.name, exit, deal, card, quantity, cost, cashback, points,
            portal: portal ? { name: portal.name, rate: portal.rate, back: portalBack, points: portal.points } : null, portalNotes: portal?.notes ?? [],
            profit, costcoCash, value: profit + costcoCash + points * (card ? prefs.cards[String(card.id)]?.pointCents ?? 0 : 0) / 100,
            reasons: mine, notes: cancel.lower ? [cancel.lower.text] : [],
          });
        }
      }
    }
    return out;
  }

  const speed = (g: GroupId) => input.history[g]?.pay?.median ?? 999;
  const better = (a: Choice, b: Choice) =>
    Number(a.reasons.length > 0) - Number(b.reasons.length > 0)
    || b.value - a.value
    || b.points - a.points
    || Number(!!storeInfo(a.storeName).offByDefault) - Number(!!storeInfo(b.storeName).offByDefault)
    || speed(a.exit.group) - speed(b.exit.group)
    || a.storeName.localeCompare(b.storeName) || (a.card?.id ?? 0) - (b.card?.id ?? 0);

  const rows: BuyRow[] = [];
  const left = new Set(items);
  let more = 0;
  for (;;) {
    let pick: { it: Item; c: Choice } | null = null;
    for (const it of left) {
      const best = choicesFor(it).sort(better)[0];
      if (!best || best.reasons.length) continue;
      if (!pick || best.value > pick.c.value || (best.value === pick.c.value && it.key < pick.it.key)) pick = { it, c: best };
    }
    if (!pick) break;
    if (rows.length >= MAX_ROWS) {
      for (const it of [...left]) if (choicesFor(it).some(c => !c.reasons.length)) { more++; left.delete(it); }
      break;
    }
    const { it, c } = pick;
    left.delete(it);
    rows.push(rowOf(it, c, input));
    if (c.store === 'walmart' && !it.product.titles.some(isApple)) state.walmart++;
    state.owed[c.exit.group] = r2((state.owed[c.exit.group] ?? 0) + c.exit.payout * c.quantity);
    state.card.set(c.card!.id, (state.card.get(c.card!.id) ?? 0) + c.cost);
    const cs = `${c.card!.id}:${c.store}`;
    state.cardStore.set(cs, (state.cardStore.get(cs) ?? 0) + c.cost);
  }

  // Picked by worth (Costco cash included); shown by the profit figure beside each row.
  rows.sort((a, b) => b.profitTotal - a.profitTotal);

  const blocked: BlockedRow[] = [...left].map(it => {
    const all = choicesFor(it);
    if (!all.length) {
      const d = it.choices[0].deal;
      return { key: it.key, title: it.title, group: d.group, groupName: GROUP_LABEL_LONG[d.group], store: null, profitEach: null, reasons: [{ code: 'no_link' as const, text: 'No online store link or price from the group' }] };
    }
    // The choice closest to working: the one that would earn most if nothing stopped it. A losing one is only shown as below cost.
    const best = all.sort((a, b) => Number(a.profit <= 0) - Number(b.profit <= 0) || a.reasons.length - b.reasons.length || b.value - a.value)[0];
    const money = best.reasons.find(r => r.code === 'below_cost');
    return {
      key: it.key, title: it.title, group: best.exit.group, groupName: GROUP_LABEL_LONG[best.exit.group], store: best.storeName,
      reasons: money ? [money] : best.reasons, profitEach: r2(best.profit / best.quantity),
    };
  }).sort((a, b) => Number(isLoss(a)) - Number(isLoss(b)) || (b.profitEach ?? -Infinity) - (a.profitEach ?? -Infinity) || a.title.localeCompare(b.title));

  const taxUnknown = [...new Set(rows.filter(r => input.tax[storeKey(r.store)] == null).map(r => r.store))];
  return {
    rows, more, blocked,
    storePauses: [...new Set([...Object.keys(prefs.stores).filter(s => prefs.stores[s]), ...input.cancels.map(c => storeKey(c.platform))])]
      .flatMap(s => { const name = storeInfo(input.cancels.find(c => storeKey(c.platform) === s)?.platform ?? s).name; const p = pauseOf(s, name); return p ? [{ store: name, text: p.text }] : []; }),
    atRisk: atRiskUnits(input),
    totalProfit: r2(rows.reduce((n, r) => n + r.profitTotal, 0)),
    taxUnknown,
  };
}

const isLoss = (b: BlockedRow) => b.reasons[0]?.code === 'below_cost' || b.reasons[0]?.code === 'no_link';

export const GROUP_LABEL_LONG: Record<GroupId, string> = { ...GROUP_LABEL, bg: 'BuyingGroup' };

function rowOf(it: Item, c: Choice, input: PlanInput): BuyRow {
  const { now, prefs } = input;
  const h = input.history[c.exit.group];
  const card = c.card!;
  const group = GROUP_LABEL_LONG[c.exit.group];
  const notes: string[] = [];
  if (c.exit.openUnits <= 0 && c.exit.mustReserve) notes.push(`Reserve ${c.quantity} at ${group} before you buy`);
  if (c.offer.inStock === null) notes.push(`Stock at ${c.storeName} is not confirmed`);
  notes.push(...c.notes, ...c.portalNotes);
  const due = prefs.cards[String(card.id)]?.dueDay;
  if (due && h?.pay) {
    const bill = billDue(due, now);
    if (now.getTime() + h.pay.slow * DAY_MS > bill.getTime()) notes.push(`${group} may pay after this card's bill is due (${dayName(bill, now)})`);
  }
  if (c.exit.expires && c.exit.expires.getTime() - now.getTime() < 4 * DAY_MS) notes.push(`The ${group} deal ends ${dayName(c.exit.expires, now)}`);
  const spread = r2(c.exit.payout - r2(c.cost / c.quantity));
  const back = [
    c.cashback > 0 ? `${card.name} gives back ${usd(c.cashback)}` : '',
    c.portal && c.portal.back > 0 ? `${c.portal.name} ${usd(c.portal.back)}` : '',
  ].filter(Boolean).join(' and ');
  const other = it.choices.flatMap(x => x.exits).filter(e => e.group !== c.exit.group).sort((a, b) => b.payout - a.payout)[0];
  const parts = [
    `${group} pays ${usd(c.exit.payout)}, ${spread === 0 ? 'the same as it costs' : `${usd(Math.abs(spread))} ${spread > 0 ? 'over' : 'under'} cost`}`,
    back,
    c.exit.openUnits > 0 ? `you have ${c.exit.openUnits} reserved` : '',
    other && c.exit.payout - other.payout >= 0.01 ? `${GROUP_LABEL_LONG[other.group]} pays ${usd(r2(c.exit.payout - other.payout))} less` : '',
  ].filter(Boolean);
  return {
    key: it.key, title: c.deal.title, store: c.storeName, url: c.offer.url, price: c.offer.price, checkedAt: c.offer.checkedAt ?? null, quantity: c.quantity,
    card: { id: card.id, name: card.name, last4: card.last4, back: c.cashback, points: c.points },
    portal: c.portal, group: c.exit.group, groupName: group, groupHref: c.exit.href, payout: c.exit.payout,
    reserved: Math.min(c.exit.openUnits, c.quantity), profitEach: r2(c.profit / c.quantity), profitTotal: c.profit, costcoCash: c.costcoCash, cost: c.cost,
    pay: h?.pay ?? null, short: h?.short ?? null, why: `${parts.join('; ')}.`, notes,
  };
}

/** Units reserved with a group whose order was lately cancelled and that nothing has replaced. The person's own cancels count too: the units are just as short. */
function atRiskUnits(input: PlanInput): Plan['atRisk'] {
  const mine = input.cancels.filter(c => c.mine && c.at.getTime() > input.now.getTime() - 14 * DAY_MS).sort((a, b) => b.at.getTime() - a.at.getTime());
  return input.deals.filter(d => d.openUnits > 0).flatMap(d => {
    const c = mine.find(x => sameProduct({ titles: [d.title], asins: d.asins }, [x.item], []));
    if (!c) return [];
    const units = Math.min(d.openUnits, c.units ?? d.openUnits);
    const name = GROUP_LABEL_LONG[d.group];
    const who = c.by === 'store' ? `${c.platform} cancelled the order` : `the ${c.platform} order was cancelled`;
    return [{ group: d.group, groupName: name, title: d.title, units, text: `${units} reserved at ${name} may go unfilled: ${who}${c.exact ? ` (${dayName(c.at, input.now)})` : ''}.${d.expires ? ` The reservation ends ${dayName(d.expires, input.now)}.` : ''}` }];
  });
}
