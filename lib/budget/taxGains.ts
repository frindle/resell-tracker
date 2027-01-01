// Works out one account's gains for a year without assuming which shares were sold. Pure.
// The trades are cut at each day whose holdings are known (a Mark). For the sales between two of them, in this order:
// 1. tax lots at both ends: the lots that are gone are the ones that were sold;
// 2. the broker's cost at both ends: what was sold cost (cost before + bought since - cost of what is left), with wash sale adjustments already in it;
// 3. the lots before, or the whole trade history, sold in the order that leaves the cost the broker reports.
// A sale none of them explains is listed as unsure, never guessed.
import { laDay } from '../books/dates.ts';

export type Trade = { type: string; day: string; symbol: string | null; kind: string | null; units: number; amount: number; usd: boolean };
/** `each` is the cost of one share. */
export type Lot = { day: string; units: number; each: number };
/** `cost` is what the whole position cost, null when the broker does not say. `lots` is there only when they add up to the whole position. */
export type Position = { units: number; cost: number | null; lots?: Lot[] };
/** What was held when `day` ended. `whole`: the broker's list of everything, so a symbol it leaves out was not held. */
export type Mark = { day: string; held: ReadonlyMap<string, Position>; whole?: boolean };
export type Unsure = { day: string; symbol: string; proceedsCents: number };
export type Gains = { shortCents: number; longCents: number; dividendsCents: number; interestCents: number; unsure: Unsure[] };

const BUYS = new Set(['BUY', 'REI']);
/** These change how many shares there are, or what they cost, in a way the list does not explain. */
const CHANGES = new Set(['SPLIT', 'STOCK_DIVIDEND', 'TRANSFER', 'EXTERNAL_ASSET_TRANSFER_IN', 'EXTERNAL_ASSET_TRANSFER_OUT', 'ADJUSTMENT', 'OPTIONASSIGNMENT', 'OPTIONEXERCISE']);
const OPTION_CLOSE = new Set(['SELL_TO_CLOSE', 'BUY_TO_CLOSE', 'OPTIONEXPIRATION']);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
/** Costs are rounded differently by everyone: within a dollar or 1%. */
const sameCost = (a: number, b: number) => Math.abs(a - b) <= Math.max(1, 0.01 * Math.max(Math.abs(a), Math.abs(b)));
const yearLater = (day: string) => `${Number(day.slice(0, 4)) + 1}${day.slice(4)}`;
/** Long-term means held for more than a year: sold after the same date one year on. */
const isLong = (bought: string, sold: string) => sold > yearLater(bought);

/** Short-term losses first, then long-term losses, no gain, long-term gains, short-term gains: how brokers that sell for the lowest tax go about it. */
function taxRank(lot: Lot, price: number, sold: string): number {
  const long = isLong(lot.day, sold), gain = near(price, lot.each) ? 0 : price - lot.each;
  return gain < 0 ? (long ? 1 : 0) : gain === 0 ? (long ? 3 : 2) : long ? 4 : 5;
}
const ORDERS: ((price: number, sold: string) => (a: Lot, b: Lot) => number)[] = [
  () => (a, b) => a.day.localeCompare(b.day),
  (price, sold) => (a, b) => taxRank(a, price, sold) - taxRank(b, price, sold) || b.each - a.each,
  () => (a, b) => b.each - a.each,
  () => (a, b) => b.day.localeCompare(a.day),
];

/** One symbol's history played through in one order of sale. Null when it sells shares it never bought. */
function replay(list: readonly Trade[], order: (typeof ORDERS)[number], year: number, start: readonly Lot[] = []): { short: number; long: number; left: number } | null {
  let lots = start.map(l => ({ ...l })), short = 0, long = 0;
  for (const t of list) {
    const units = Math.abs(t.units), each = Math.abs(t.amount) / units;
    if (!units) continue;
    if (t.type !== 'SELL') { lots.push({ day: t.day, units, each }); continue; }
    lots.sort(order(each, t.day));
    let left = units;
    for (const lot of lots) {
      const n = Math.min(left, lot.units);
      if (t.day.startsWith(`${year}-`)) { if (isLong(lot.day, t.day)) long += n * (each - lot.each); else short += n * (each - lot.each); }
      left -= n; lot.units -= n;
      if (left <= 1e-9) break;
    }
    if (left > 1e-4 * units) return null;
    lots = lots.filter(l => l.units > 1e-9);
  }
  return { short, long, left: lots.reduce((s, l) => s + l.units * l.each, 0) };
}

const NONE: Position = { units: 0, cost: 0, lots: [] };
const simple = (l: readonly Trade[]) => !l.some(t => CHANGES.has(t.type) || !t.usd || t.kind === 'option' || t.kind?.startsWith('future'));
const net = (l: readonly Trade[]) => l.reduce((s, t) => s + (t.type === 'SELL' ? -1 : 1) * Math.abs(t.units), 0);
const money = (l: readonly Trade[]) => l.reduce((s, t) => s + Math.abs(t.amount), 0);
/** One symbol's trades in order. Same day: buys first, so a day's round trip finds its shares. */
const ofSymbol = (all: readonly Trade[], symbol: string) => all.filter(t => t.symbol === symbol && (t.type === 'SELL' || BUYS.has(t.type) || CHANGES.has(t.type)))
  .sort((a, b) => a.day.localeCompare(b.day) || Number(a.type === 'SELL') - Number(b.type === 'SELL'));

/** The marks that, with the trades after them, add up to what is held now. A mark that does not is wrong or out of step, so it is not used. */
function usable(symbol: string, list: readonly Trade[], now: Position, marks: readonly Mark[]): { day: string; at: Position; whole: boolean }[] {
  return marks.flatMap(m => {
    const at = m.held.get(symbol) ?? (m.whole ? NONE : null), after = list.filter(t => t.day > m.day);
    const fits = at && simple(after) && near(at.units + net(after), now.units) && (after.length || at.cost == null || now.cost == null || sameCost(at.cost, now.cost));
    return fits ? [{ day: m.day, at, whole: !!m.whole }] : [];
  }).sort((a, b) => a.day.localeCompare(b.day) || Number(b.whole) - Number(a.whole));
}

/** The lots in `from`, plus what was bought after `day`, that are not in `to`. Null when the two lists do not fit together, as when a wash sale moved a purchase date. */
function gone(from: readonly Lot[], day: string, part: readonly Trade[], to: readonly Lot[]): Lot[] | null {
  const buys = part.filter(t => t.type !== 'SELL'), sum = new Map<string, { units: number; cost: number }>();
  // Everything bought after `day` is one group: a trade and its lot can be dated a day apart.
  const add = (on: string, units: number, cost: number) => { const k = on > day ? buys[0]?.day ?? on : on, s = sum.get(k) ?? { units: 0, cost: 0 }; sum.set(k, { units: s.units + units, cost: s.cost + cost }); };
  for (const l of from) add(l.day, l.units, l.units * l.each);
  for (const t of buys) add(t.day, Math.abs(t.units), Math.abs(t.amount));
  const slack = 1e-4 * [...sum.values()].reduce((s, l) => s + l.units, 0);
  for (const l of to) add(l.day, -l.units, -l.units * l.each);
  const left = [...sum].filter(([, l]) => Math.abs(l.units) > slack);
  return left.some(([, l]) => l.units < 0) ? null : left.map(([on, l]) => ({ day: on, units: l.units, each: l.cost / l.units }));
}

/** The gain on the sales in `part`: the trades after `day`, when `from` was held, up to when `to` was. `history` is every trade up to then. */
function worked(part: readonly Trade[], history: readonly Trade[], from: Position | null, day: string, to: Position, year: number): { short: number; long: number } | null {
  const sales = part.filter(t => t.type === 'SELL'), buys = part.filter(t => BUYS.has(t.type));
  // shortcut: when several sales sold lots of different ages, the oldest lots are matched to the first sale. Save the lots more often if that split ever matters.
  const sold = from?.lots && to.lots ? gone(from.lots, day, part, to.lots) : null, exact = sold && replay(sales, ORDERS[0], year, sold);
  if (exact) return exact;

  const seed = from?.lots, plays = seed || (simple(history) && near(net(history), to.units)) ? ORDERS.flatMap(o => replay(seed ? part : history, o, year, seed) ?? []) : [];
  const off = (p: { left: number }) => (to.cost == null ? 0 : Math.abs(p.left - to.cost));
  const best = plays.length ? plays.reduce((a, b) => (off(b) < off(a) - 0.005 ? b : a)) : null;
  const fits = best && (to.cost == null ? plays.every(p => sameCost(p.long, best.long) && sameCost(p.short, best.short)) : sameCost(best.left, to.cost)) ? best : null;
  if (from?.cost == null || to.cost == null || !sales.every(t => t.day.startsWith(`${year}-`))) return fits;
  const gain = money(sales) - (from.cost + money(buys) - to.cost), last = sales[sales.length - 1].day;
  // The total is the broker's. How much of it is long-term needs lots or a history that fits. Without one it is long only when nothing was bought in the year before, else short, the higher tax.
  const long = fits ? fits.long : [...(seed ?? history.filter(t => t.type !== 'SELL')), ...buys].some(l => !isLong(l.day, last)) ? 0 : gain;
  return { short: gain - long, long };
}

/** `trades` is the whole history the broker gives, `held` what the account holds now, `marks` what it held on earlier days. */
export function gainsOf(trades: readonly Trade[], held: ReadonlyMap<string, Position>, year: number, marks: readonly Mark[] = []): Gains {
  const inYear = (t: Trade) => t.day.startsWith(`${year}-`);
  const sum = (types: string[]) => Math.round(trades.filter(t => types.includes(t.type) && inYear(t)).reduce((s, t) => s + t.amount, 0) * 100);
  let short = 0, long = sum(['CAPITAL_GAINS_LONG']) / 100;
  const unsure: Unsure[] = [], symbols = new Set<string>();
  const flag = (t: Trade) => unsure.push({ day: t.day, symbol: t.symbol ?? 'Not named', proceedsCents: Math.round(Math.abs(t.amount) * 100) });
  // Options, and sales of something the feed could not name, are listed and not worked out.
  for (const t of trades) if (inYear(t)) { if (OPTION_CLOSE.has(t.type) || (t.type === 'SELL' && !t.symbol)) flag(t); else if (t.type === 'SELL' && t.units) symbols.add(t.symbol!); }

  for (const symbol of symbols) {
    const list = ofSymbol(trades, symbol), now = held.get(symbol) ?? NONE;
    // A money market fund is cash at $1.00 a share: no gain.
    if (/XX$/.test(symbol) && list.every(t => t.type !== 'SELL' || near(Math.abs(t.amount), Math.abs(t.units)))) continue;
    let from = null as Position | null, day = '';
    for (const m of [...usable(symbol, list, now, marks), { day: '9999', at: now, whole: true }]) {
      const part = list.filter(t => t.day > day && t.day <= m.day), sales = part.filter(t => t.type === 'SELL' && inYear(t) && t.units);
      if (sales.length) { const g = worked(part, list.filter(t => t.day <= m.day), from, day, m.at, year); if (g) { short += g.short; long += g.long; } else sales.forEach(flag); }
      // Nothing traded in between: two views of the same shares. The broker's cost counts, and lots are kept from whichever has them.
      const was = from;
      from = part.length || !was ? m.at : { units: m.at.units, cost: m.whole ? m.at.cost ?? was.cost : was.cost ?? m.at.cost, lots: m.at.lots ?? was.lots };
      day = m.day;
    }
  }
  return {
    shortCents: Math.round(short * 100), longCents: Math.round(long * 100),
    // A fund's short-term gain payout is taxed like a dividend.
    dividendsCents: sum(['DIVIDEND', 'SUBSTITUTE_DIVIDEND', 'CAPITAL_GAINS_SHORT']), interestCents: sum(['INTEREST']),
    unsure: unsure.sort((a, b) => a.day.localeCompare(b.day)),
  };
}

/** How many held symbols have tax lots, and which symbols in typed-in lists do not match the shares or cost the broker reports. */
export function lotState(trades: readonly Trade[], held: ReadonlyMap<string, Position>, marks: readonly Mark[]): { positions: number; known: number; off: string[] } {
  const good = (s: string, l: readonly Mark[]) => usable(s, ofSymbol(trades, s), held.get(s) ?? NONE, l);
  const open = [...held].filter(([, p]) => p.units), typed = marks.filter(m => !m.whole);
  return {
    positions: open.length, known: open.filter(([s, p]) => p.lots || good(s, marks).some(m => m.at.lots)).length,
    off: [...new Set(typed.flatMap(m => [...m.held.keys()].filter(s => !good(s, [m]).length)))].sort(),
  };
}

/** The day of a broker's timestamp, '' when it has none. Midnight UTC means the broker gave only a date. */
export function tradeDay(v: unknown): string {
  const s = typeof v === 'string' ? v : '', at = new Date(s);
  return Number.isNaN(at.getTime()) ? '' : /^\d{4}-\d\d-\d\d(T00:00:00(\.0+)?Z?)?$/.test(s) ? s.slice(0, 10) : laDay(at);
}

/** A broker's tax lots, or undefined unless each has a date, a size and a cost and together they are the whole position. */
export function readLots(v: unknown, units: number): Lot[] | undefined {
  if (!Array.isArray(v) || !v.length) return undefined;
  const lots = v.map((l): Lot => {
    const n = Number(l?.quantity ?? NaN), cost = Number(l?.cost_basis ?? n * Number(l?.purchase_price ?? l?.purchased_price ?? NaN));
    return { day: tradeDay(l?.original_purchase_datetime ?? l?.original_purchase_date), units: n, each: cost / n };
  });
  const good = lots.every(l => l.day && l.units > 0 && l.each >= 0 && Number.isFinite(l.each));
  return good && Math.abs(lots.reduce((s, l) => s + l.units, 0) - units) <= 1e-4 * units ? lots : undefined;
}

/** Adds one holding line to a symbol. A cost of 0 for shares that exist means the broker does not know it. */
export function addHeld(held: Map<string, Position>, symbol: string, units: number, cost: number | null, lots?: Lot[]): void {
  const was = held.get(symbol) ?? NONE, known = cost != null && (cost > 0 || !units) ? cost : null;
  const all = was.lots && lots && [...was.lots, ...lots];
  held.set(symbol, { units: was.units + units, cost: known == null || was.cost == null ? null : was.cost + known, ...(all && { lots: all }) });
}

/**
 * The start-of-year positions to keep after a read. A position can still change until `settled` (the year's first trading day), because a broker's figures lag.
 * After that only the cost may follow the broker, and only while nothing was traded this year: otherwise a sale that shows up in the holdings
 * before it shows up in the trade list would quietly become the new start.
 */
export function startPositions(old: ReadonlyMap<string, Position> | null, held: ReadonlyMap<string, Position>, trades: readonly Trade[], year: number, today: string, settled: string): Map<string, Position> | null {
  if (!old && today >= settled) return null; // linked too late to know
  const traded = new Set(trades.filter(t => t.symbol && t.day >= `${year}-01-01` && (t.type === 'SELL' || BUYS.has(t.type) || CHANGES.has(t.type))).map(t => t.symbol));
  const next = new Map(old ?? []);
  if (today < settled) for (const s of [...next.keys()]) if (!held.has(s) && !traded.has(s)) next.delete(s);
  for (const [s, p] of held) {
    const was = next.get(s);
    if (!traded.has(s) && (today < settled || (was && near(was.units, p.units)))) { const lots = p.lots ?? was?.lots; next.set(s, { units: p.units, cost: p.cost ?? was?.cost ?? null, ...(lots && { lots }) }); }
  }
  return next;
}
