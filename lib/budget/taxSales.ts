// Reads a brokerage's closed lots (realized gains) file. Brokers name the columns differently, so they are found by their words.
// Runs in the browser: only the totals are sent and kept.
import { parseDate } from './csv.ts';

export type ClosedLots = { shortCents: number; longCents: number; rows: number; /** Sold in another year. */ otherYears: number; /** Had a sale date but no usable gain or term. */ unread: number };

const find = (head: readonly string[], re: RegExp, not?: RegExp) => head.findIndex(h => re.test(h) && !not?.test(h));
const SOLD = /date.*(sold|sale|clos|dispos)|(sold|sale|clos(e|ed|ing)|dispos\w*).*date|^sold$/i, GAIN = /gain|loss/i, NOT_GAIN = /%|percent|disallow|wash/i;

/** Cents from "$1,234.5678", "(12.50)" or "-12.5"; null when it is not a number. */
function amount(s: string | undefined): number | null {
  const t = (s ?? '').replace(/[$,\s+]/g, '').replace(/^\((.*)\)$/, '-$1');
  return /^-?\d*\.?\d+$|^-?\d+\.$/.test(t) ? Math.round(Number(t) * 100) || 0 : null;
}

/** null when the file has no header row naming a sale date and a gain (or proceeds and cost). */
export function readClosedLots(table: readonly (readonly string[])[], year: number): ClosedLots | null {
  const at = table.findIndex(r => find(r, SOLD) >= 0 && (find(r, GAIN, NOT_GAIN) >= 0 || (find(r, /proceeds/i) >= 0 && find(r, /cost/i) >= 0)));
  if (at < 0) return null;
  const head = table[at], rows = table.slice(at + 1);
  const col = {
    sold: find(head, SOLD), got: find(head, /date.*(acquired|open|purchase)|(acquired|open(ed|ing)?|purchase\w*).*date|^acquired$/i), proceeds: find(head, /proceeds/i, /per|price/i), cost: find(head, /cost/i, /per|price/i),
    short: find(head, /^(?=.*(short|\bst\b)).*(gain|loss)/i, NOT_GAIN), long: find(head, /^(?=.*(long|\blt\b)).*(gain|loss)/i, NOT_GAIN),
    gain: find(head, GAIN, /%|percent|disallow|wash|short|long|\bst\b|\blt\b/i), term: find(head, /\bterm\b|holding period/i, GAIN), wash: find(head, /disallow/i),
  };
  const day = (r: readonly string[], i: number) => (i < 0 ? null : parseDate(r[i] ?? '', 'mdy'));
  const out: ClosedLots = { shortCents: 0, longCents: 0, rows: 0, otherYears: 0, unread: 0 };
  for (const r of rows) {
    const sold = day(r, col.sold);
    if (!sold) continue; // blank lines, totals, footnotes
    if (!sold.startsWith(`${year}-`)) { out.otherYears++; continue; }
    const p = amount(r[col.proceeds]), c = amount(r[col.cost]), plain = p != null && c != null ? p - Math.abs(c) : null;
    // a disallowed wash sale loss is added back, unless the file's gain already has it
    const real = (g: number | null) => (g != null && g === plain ? g + Math.abs(amount(r[col.wash]) ?? 0) : g);
    let s = real(amount(r[col.short])), l = real(amount(r[col.long]));
    if (s == null && l == null) {
      const g = real(amount(r[col.gain]) ?? plain), got = day(r, col.got), term = r[col.term] ?? '';
      const isLong = /long|\blt\b/i.test(term) ? true : /short|\bst\b/i.test(term) ? false : got ? sold > `${Number(got.slice(0, 4)) + 1}${got.slice(4)}` : null;
      if (g == null || isLong == null) { out.unread++; continue; }
      if (isLong) l = g; else s = g;
    }
    out.shortCents += s ?? 0; out.longCents += l ?? 0; out.rows++;
  }
  return out;
}

/** One tax lot as typed or uploaded: `cost` is what the whole lot cost. */
export type LotRow = [symbol: string, bought: string, shares: number, cost: number];

/** Reads open tax lots. With a header row the columns are found by their words; without one they are symbol, purchase date, shares, total cost. */
export function readOpenLots(table: readonly (readonly string[])[]): { rows: LotRow[]; unread: number } {
  const SYMBOL = /symbol|ticker/i, BOUGHT = /date|acquired|opened|purchased/i, SHARES = /quantity|shares|units|^qty/i, PER = /per|\/|price|average|avg/i;
  const at = table.findIndex(r => find(r, SYMBOL) >= 0 && find(r, BOUGHT, /sold|clos/i) >= 0), head = at < 0 ? ['symbol', 'date', 'shares', 'cost'] : table[at];
  const col = { symbol: find(head, SYMBOL), bought: find(head, BOUGHT, /sold|clos/i), shares: find(head, SHARES, PER), cost: find(head, /cost/i, PER), each: find(head, /(cost|price|basis).*(per|share|unit)|(per|unit|average|avg).*(cost|price)|purchase price/i) };
  const number = (s: string | undefined) => { const n = (s ?? '').replace(/[$,\s]/g, ''); return /^\d*\.?\d+$|^\d+\.$/.test(n) ? Number(n) : null; };
  const rows: LotRow[] = []; let unread = 0;
  for (const r of table.slice(at + 1)) {
    if (!r.some(c => c.trim())) continue;
    const symbol = (r[col.symbol] ?? '').trim().toUpperCase(), bought = parseDate(r[col.bought] ?? '', 'mdy'), shares = number(r[col.shares]), each = number(r[col.each]);
    const cost = number(r[col.cost]) ?? (each != null && shares != null ? Math.round(each * shares * 1e4) / 1e4 : null);
    // a cell too many is most likely a cost typed as 1,500, which would be read as 1
    if (symbol && bought && shares && cost != null && !r.slice(head.length).some(c => c.trim())) rows.push([symbol, bought, shares, cost]); else unread++;
  }
  return { rows, unread };
}
