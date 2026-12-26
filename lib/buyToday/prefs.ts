// One user's "Buy today" settings: stores, memberships, optional card details, minimum profit, what each group may owe,
// and who shares their household. Stored as JSON in that user's own Setting row. Pure, unit tested.
import type { GroupId } from '../crossGroup.ts';
import { storeInfo, storeKey } from './stores.ts';

export const BUY_TODAY_KEY = 'buy_today_settings';
export const GROUPS: readonly GroupId[] = ['bfmr', 'bg', 'bigsky'];

export type CapPeriod = 'month' | 'quarter' | 'year';
/** "5% at Costco up to $1,500 a quarter, then 1%". `store` '' = everywhere. */
export type CardCap = { store: string; period: CapPeriod; amount: number; rateAfter: number };
export type CardPrefs = {
  creditLimit?: number;
  /** Day of the month the bill is due, 1 to 31. */
  dueDay?: number;
  /** Only suggest this card at these stores (store keys). Absent = guessed from its name; [] = any store. */
  stores?: string[];
  caps?: CardCap[];
  /** What the person says a point is worth, in cents. Used only to choose between cards, never counted as profit. */
  pointCents?: number;
};
export type BuyTodayPrefs = {
  /** False until the person saves once: the stores are then a guess from past orders. */
  saved: boolean;
  stores: Record<string, boolean>;
  costco: 'none' | 'member' | 'executive';
  samsClub: boolean;
  /** Dollars per unit. */
  minProfit: number;
  /** The most units of one item to suggest at once. */
  maxUnits: number;
  /** Most each group may owe, in dollars. Absent = no limit set. */
  groupCaps: Partial<Record<GroupId, number>>;
  cards: Record<string, CardPrefs>;
  /** User ids this person says live in the same household. It counts only when both say so. */
  household: number[];
};

export const DEFAULT_MIN_PROFIT = 1;
/** A guess: stores rarely publish their limits, and two of an item is commonly allowed. The store's own page decides. */
export const DEFAULT_MAX_UNITS = 2;

export const DEFAULT_PREFS: BuyTodayPrefs = {
  saved: false, stores: {}, costco: 'none', samsClub: false, minProfit: DEFAULT_MIN_PROFIT, maxUnits: DEFAULT_MAX_UNITS, groupCaps: {}, cards: {}, household: [],
};

const num = (v: unknown, min: number, max: number): number | undefined => {
  if (v === '' || v == null || typeof v === 'boolean') return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
};
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const PERIODS: readonly CapPeriod[] = ['month', 'quarter', 'year'];

function cleanCard(raw: unknown): CardPrefs {
  const r = obj(raw);
  const out: CardPrefs = {};
  const limit = num(r.creditLimit, 1, 10_000_000);
  if (limit !== undefined) out.creditLimit = limit;
  const due = num(r.dueDay, 1, 31);
  if (due !== undefined) out.dueDay = Math.trunc(due);
  const pt = num(r.pointCents, 0, 10);
  if (pt !== undefined) out.pointCents = pt;
  if (Array.isArray(r.stores)) out.stores = [...new Set(r.stores.filter((s): s is string => typeof s === 'string').map(storeKey).filter(Boolean))].slice(0, 30);
  if (Array.isArray(r.caps)) {
    out.caps = r.caps.slice(0, 10).flatMap(c => {
      const x = obj(c);
      const amount = num(x.amount, 1, 10_000_000);
      const period = PERIODS.find(p => p === x.period);
      if (amount === undefined || !period) return [];
      return [{ store: typeof x.store === 'string' ? storeKey(x.store) : '', period, amount, rateAfter: num(x.rateAfter, 0, 100) ?? 0 }];
    });
  }
  return out;
}

/**
 * Any input to valid settings: unknown fields are dropped and out-of-range numbers fall back. `allow` limits the card and
 * household ids to ones the caller has checked, so a request naming somebody else's card stores nothing about it.
 */
export function cleanPrefs(raw: unknown, allow?: { cardIds: ReadonlySet<number>; userIds: ReadonlySet<number> }): BuyTodayPrefs {
  const r = obj(raw);
  const stores: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj(r.stores)).slice(0, 200)) { const key = storeKey(k); if (key && typeof v === 'boolean') stores[key] = v; }
  const groupCaps: BuyTodayPrefs['groupCaps'] = {};
  for (const g of GROUPS) { const n = num(obj(r.groupCaps)[g], 0, 100_000_000); if (n !== undefined) groupCaps[g] = n; }
  const cards: Record<string, CardPrefs> = {};
  for (const [id, c] of Object.entries(obj(r.cards)).slice(0, 200)) {
    const n = Number(id);
    if (!Number.isInteger(n) || (allow && !allow.cardIds.has(n))) continue;
    const clean = cleanCard(c);
    if (Object.keys(clean).length) cards[String(n)] = clean;
  }
  const household = Array.isArray(r.household)
    ? [...new Set(r.household.map(Number).filter(n => Number.isInteger(n) && n > 0 && (!allow || allow.userIds.has(n))))].slice(0, 20) : [];
  return {
    saved: r.saved === true,
    stores,
    costco: r.costco === 'member' || r.costco === 'executive' ? r.costco : 'none',
    samsClub: r.samsClub === true,
    minProfit: num(r.minProfit, 0, 100_000) ?? DEFAULT_MIN_PROFIT,
    maxUnits: Math.trunc(num(r.maxUnits, 1, 100) ?? DEFAULT_MAX_UNITS),
    groupCaps, cards, household,
  };
}

export function parsePrefs(value: string | null | undefined): BuyTodayPrefs {
  if (!value) return { ...DEFAULT_PREFS };
  try { return cleanPrefs(JSON.parse(value)); } catch { return { ...DEFAULT_PREFS }; }
}

/** Before the first save, the stores the person has ordered from are on, except those that are off by default. */
export function withStoreDefaults(p: BuyTodayPrefs, orderedFrom: readonly string[]): BuyTodayPrefs {
  if (p.saved) return p;
  const stores: Record<string, boolean> = { ...p.stores };
  for (const name of orderedFrom) { const i = storeInfo(name); if (i.key && !(i.key in stores)) stores[i.key] = !i.offByDefault; }
  return { ...p, stores };
}

/** Everyone who shares this person's limits: only those who named them back. Never includes the person. */
export function householdOf(uid: number, prefsByUser: ReadonlyMap<number, Pick<BuyTodayPrefs, 'household'>>): number[] {
  const mine = prefsByUser.get(uid)?.household ?? [];
  return mine.filter(o => o !== uid && (prefsByUser.get(o)?.household ?? []).includes(uid));
}

// A store's own card earns its rate at that store only. The app keeps one flat cashback rate per card, so without this an
// "Amazon Store Card" at 5% would look like 5% everywhere.
const CARD_STORE_WORDS: [RegExp, string][] = [
  [/\bamazon\b|\bprime\b/i, 'amazon'], [/\bwalmart\b/i, 'walmart'], [/\btarget\b|\bredcard\b/i, 'target'],
  [/\bbest\s?buy\b/i, 'bestbuy'], [/\blowe'?s\b/i, 'lowes'], [/\bhome\s?depot\b/i, 'homedepot'], [/\bstore card\b/i, 'amazon'],
];
export function guessCardStores(name: string): string[] {
  const hit = CARD_STORE_WORDS.find(([re]) => re.test(name));
  return hit ? [hit[1]] : [];
}

/** Costco does not take American Express. */
const isAmex = (name: string, program: string | null | undefined) => /\bamex\b|american express/i.test(`${name} ${program ?? ''}`);

export function cardWorksAt(card: { name: string; milesProgram?: string | null }, prefs: CardPrefs | undefined, store: string): boolean {
  if (store === 'costco' && isAmex(card.name, card.milesProgram)) return false;
  const only = prefs?.stores ?? guessCardStores(card.name);
  return only.length === 0 || only.includes(store);
}
