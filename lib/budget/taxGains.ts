// Works out one account's gains from its buys and sells: oldest shares first (how most brokers sell unless told otherwise), or lowest tax first. Pure.
// A sale whose cost is not certain is never guessed: it goes on the `unsure` list for the person to add by hand.
// shortcut: wash sales and hand-picked lots are not seen here; the broker's own tax form is right when it arrives.
export type Trade = { type: string; day: string; symbol: string | null; kind: string | null; units: number; amount: number; usd: boolean };
export type Unsure = { day: string; symbol: string; proceedsCents: number };
export type Gains = { shortCents: number; longCents: number; dividendsCents: number; interestCents: number; unsure: Unsure[] };

const BUYS = new Set(['BUY', 'REI']);
/** These change how many shares there are, or what they cost, in a way the list does not explain. */
const CHANGES = new Set(['SPLIT', 'STOCK_DIVIDEND', 'TRANSFER', 'EXTERNAL_ASSET_TRANSFER_IN', 'EXTERNAL_ASSET_TRANSFER_OUT', 'ADJUSTMENT', 'OPTIONASSIGNMENT', 'OPTIONEXERCISE']);
const OPTION_CLOSE = new Set(['SELL_TO_CLOSE', 'BUY_TO_CLOSE', 'OPTIONEXPIRATION']);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
/** Long-term means held for more than a year: sold after the same date one year on. */
const isLong = (bought: string, sold: string) => sold > `${Number(bought.slice(0, 4)) + 1}${bought.slice(4)}`;

/** Short-term losses first, then long-term losses, no gain, long-term gains, short-term gains. Within each, the dearest shares go first: the largest loss or the smallest gain. */
function taxRank(lot: { day: string; each: number }, price: number, sold: string): number {
  const long = isLong(lot.day, sold), gain = near(price, lot.each) ? 0 : price - lot.each;
  return gain < 0 ? (long ? 1 : 0) : gain === 0 ? (long ? 3 : 2) : long ? 4 : 5;
}

/** `trades` is the account's whole history, `held` what it holds now. Shares that the history cannot explain make that symbol's sales unsure. */
export function gainsOf(trades: readonly Trade[], held: ReadonlyMap<string, number>, year: number, lowestTax = false): Gains {
  const inYear = (t: Trade) => t.day.startsWith(`${year}-`);
  const sum = (types: string[]) => Math.round(trades.filter(t => types.includes(t.type) && inYear(t)).reduce((s, t) => s + t.amount, 0) * 100);
  let short = 0, long = sum(['CAPITAL_GAINS_LONG']) / 100;
  const unsure: Unsure[] = [], bySymbol = new Map<string, Trade[]>();
  const flag = (t: Trade, symbol: string, dollars = Math.abs(t.amount)) => unsure.push({ day: t.day, symbol, proceedsCents: Math.round(dollars * 100) });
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
    const net = list.reduce((s, t) => s + (t.type === 'SELL' ? -1 : BUYS.has(t.type) ? 1 : 0) * Math.abs(t.units), 0);
    const known = near(net, held.get(symbol) ?? 0) && !list.some(t => CHANGES.has(t.type) || !t.usd || t.kind === 'option' || t.kind?.startsWith('future'));
    const lots: { day: string; units: number; each: number }[] = [];
    for (const t of list) {
      const units = Math.abs(t.units);
      if (!units) continue;
      const each = Math.abs(t.amount) / units;
      if (t.type !== 'SELL') { lots.push({ day: t.day, units, each }); continue; }
      let left = units;
      if (lowestTax) lots.sort((a, b) => taxRank(a, each, t.day) - taxRank(b, each, t.day) || b.each - a.each);
      while (known && left > 1e-9 && lots.length) {
        const lot = lots[0], n = Math.min(left, lot.units);
        if (inYear(t)) { if (isLong(lot.day, t.day)) long += n * (each - lot.each); else short += n * (each - lot.each); }
        left -= n; lot.units -= n;
        if (lot.units <= 1e-9) lots.shift();
      }
      if (inYear(t) && left > 1e-6 * units) flag(t, symbol, left * each);
    }
  }
  return {
    shortCents: Math.round(short * 100), longCents: Math.round(long * 100),
    // A fund's short-term gain payout is taxed like a dividend.
    dividendsCents: sum(['DIVIDEND', 'SUBSTITUTE_DIVIDEND', 'CAPITAL_GAINS_SHORT']), interestCents: sum(['INTEREST']),
    unsure: unsure.sort((a, b) => a.day.localeCompare(b.day)),
  };
}
