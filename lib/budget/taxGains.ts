// Works out one account's gains for a year without assuming which shares were sold. Pure.
// Best: the broker's own cost of each position. What was sold cost (cost at the start of the year + bought since - cost of what is left), whichever shares
// an automatic sale picked, and the broker's wash sale adjustments are already in it. That needs the start-of-year costs (`start`).
// Without them: the trade history, in the order of sale that leaves the cost the broker reports. A sale that neither explains is listed as unsure, never guessed.
export type Trade = { type: string; day: string; symbol: string | null; kind: string | null; units: number; amount: number; usd: boolean };
/** `cost` is what the whole position cost, null when the broker does not say. */
export type Position = { units: number; cost: number | null; /** How many tax lots the broker listed. */ lots?: number };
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

type Lot = { day: string; units: number; each: number };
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
function replay(list: readonly Trade[], order: (typeof ORDERS)[number], year: number): { short: number; long: number; left: number } | null {
  let lots: Lot[] = [], short = 0, long = 0;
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
    if (left > 1e-6 * units) return null;
    lots = lots.filter(l => l.units > 1e-9);
  }
  return { short, long, left: lots.reduce((s, l) => s + l.units * l.each, 0) };
}

/** `trades` is the whole history the broker gives, `held` what the account holds now, `start` what it held when the year began (null when that was not recorded). */
export function gainsOf(trades: readonly Trade[], held: ReadonlyMap<string, Position>, year: number, start: ReadonlyMap<string, Position> | null = null): Gains {
  const inYear = (t: Trade) => t.day.startsWith(`${year}-`), NONE: Position = { units: 0, cost: 0 };
  const sum = (types: string[]) => Math.round(trades.filter(t => types.includes(t.type) && inYear(t)).reduce((s, t) => s + t.amount, 0) * 100);
  let short = 0, long = sum(['CAPITAL_GAINS_LONG']) / 100;
  const unsure: Unsure[] = [], bySymbol = new Map<string, Trade[]>();
  const flag = (t: Trade, symbol: string) => unsure.push({ day: t.day, symbol, proceedsCents: Math.round(Math.abs(t.amount) * 100) });
  for (const t of trades) {
    // Options, and sales of something the feed could not name, are listed and not worked out.
    if (inYear(t) && (OPTION_CLOSE.has(t.type) || (t.type === 'SELL' && !t.symbol))) flag(t, t.symbol ?? 'Not named');
    else if (t.symbol) { const l = bySymbol.get(t.symbol); if (l) l.push(t); else bySymbol.set(t.symbol, [t]); }
  }

  for (const [symbol, all] of bySymbol) {
    // Same day: buys first, so a day's round trip finds its shares.
    const list = all.filter(t => t.type === 'SELL' || BUYS.has(t.type) || CHANGES.has(t.type)).sort((a, b) => a.day.localeCompare(b.day) || Number(a.type === 'SELL') - Number(b.type === 'SELL'));
    const sales = list.filter(t => t.type === 'SELL' && inYear(t) && t.units);
    if (!sales.length) continue;
    // A money market fund is cash at $1.00 a share: no gain.
    if (/XX$/.test(symbol) && sales.every(t => near(Math.abs(t.amount), Math.abs(t.units)))) continue;

    const now = held.get(symbol) ?? NONE, simple = (l: readonly Trade[]) => !l.some(t => CHANGES.has(t.type) || !t.usd || t.kind === 'option' || t.kind?.startsWith('future'));
    const net = (l: readonly Trade[]) => l.reduce((s, t) => s + (t.type === 'SELL' ? -1 : 1) * Math.abs(t.units), 0);
    const plays = simple(list) && near(net(list), now.units) ? ORDERS.flatMap(o => replay(list, o, year) ?? []) : [];
    const off = (p: { left: number }) => (now.cost == null ? 0 : Math.abs(p.left - now.cost));
    const best = plays.length ? plays.reduce((a, b) => (off(b) < off(a) - 0.005 ? b : a)) : null;
    const fits = best && (now.cost == null ? plays.every(p => sameCost(p.short + p.long, best.short + best.long)) : sameCost(best.left, now.cost)) ? best : null;

    const since = list.filter(inYear), from = start && (start.get(symbol) ?? NONE);
    if (from && from.cost != null && now.cost != null && simple(since) && near(from.units + net(since), now.units)) {
      const money = (l: readonly Trade[]) => l.reduce((s, t) => s + Math.abs(t.amount), 0), last = sales[sales.length - 1].day;
      const gain = money(sales) - (from.cost + money(since.filter(t => BUYS.has(t.type))) - now.cost);
      // The total is the broker's. How much of it is long-term needs a history that fits. Without one it is long only when nothing was bought in the year before, else short, the higher tax.
      const longPart = fits ? fits.long : list.some(t => t.type !== 'SELL' && !isLong(t.day, last)) ? 0 : gain;
      long += longPart; short += gain - longPart;
    } else if (fits) {
      short += fits.short; long += fits.long;
    } else for (const t of sales) flag(t, symbol);
  }
  return {
    shortCents: Math.round(short * 100), longCents: Math.round(long * 100),
    // A fund's short-term gain payout is taxed like a dividend.
    dividendsCents: sum(['DIVIDEND', 'SUBSTITUTE_DIVIDEND', 'CAPITAL_GAINS_SHORT']), interestCents: sum(['INTEREST']),
    unsure: unsure.sort((a, b) => a.day.localeCompare(b.day)),
  };
}

/** Adds one holding line to a symbol. A cost of 0 for shares that exist means the broker does not know it. */
export function addHeld(held: Map<string, Position>, symbol: string, units: number, cost: number | null, lots = 0): void {
  const was = held.get(symbol), known = cost != null && (cost > 0 || !units) ? cost : null;
  held.set(symbol, { units: (was?.units ?? 0) + units, cost: known == null || was?.cost === null ? null : (was?.cost ?? 0) + known, ...(lots && { lots: (was?.lots ?? 0) + lots }) });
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
    if (!traded.has(s) && (today < settled || (was && near(was.units, p.units)))) next.set(s, { units: p.units, cost: p.cost ?? was?.cost ?? null });
  }
  return next;
}
