// Pure CSV reading for the import. Runs in the browser; the server only ever sees the normalised rows.
import type { CatKind, ColumnMap, CsvRowIn, DateOrder } from './types.ts';

/** RFC4180 reader. The delimiter is the most frequent of , ; tab on the first line outside quotes. */
export function parseCsvText(text: string): string[][] {
  const t = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQ = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '"' && (inQ || i === 0 || /[,;\t\r\n]/.test(t[i - 1]))) inQ = !inQ;   // a quote opens only at the start of a cell: Pizza 12" Large stays text
    else if (!inQ && (ch === '\n' || ch === '\r')) break;
    else if (!inQ && ch in counts) counts[ch]++;
  }
  const delim = (Object.keys(counts) as string[]).reduce((best, d) => (counts[d] > counts[best] ? d : best), ',');

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  inQ = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inQ) {
      if (ch !== '"') cell += ch;
      else if (t[i + 1] === '"') { cell += '"'; i++; }
      else inQ = false;
    } else if (ch === '"' && cell === '') inQ = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  while (rows.length && rows[rows.length - 1].every(c => c.trim() === '')) rows.pop();
  return rows;
}

const SYN: Record<keyof ColumnMap, string[]> = {
  date: ['date', 'transactiondate', 'posteddate', 'postdate', 'transdate'],
  amount: ['amount', 'value', 'transactionamount'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'moneyout'],
  credit: ['credit', 'deposit', 'deposits', 'moneyin'],
  desc: ['merchant', 'merchantname', 'description', 'payee', 'name'],   // in this order of preference
  stmt: ['statementdescription', 'originaldescription'],
  category: ['category', 'categoryname'],
  group: ['categorygroup', 'parentcategory', 'group', 'mastercategory'],
  account: ['account', 'accountname'],
  type: ['type', 'transactiontype'],
};

export function guessColumns(headers: string[]): ColumnMap {
  const norm = headers.map(h => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const used = new Set<number>();
  const map: ColumnMap = { date: null, amount: null, debit: null, credit: null, desc: null, stmt: null, category: null, group: null, account: null, type: null };
  const pick = (syn: string[], byPreference: boolean): number | null => {
    const i = byPreference
      ? syn.map(s => norm.findIndex((n, j) => n === s && !used.has(j))).find(j => j >= 0) ?? -1
      : norm.findIndex((n, j) => syn.includes(n) && !used.has(j));
    if (i < 0) return null;
    used.add(i);
    return i;
  };
  for (const f of ['date', 'amount', 'debit', 'credit', 'category', 'group', 'account', 'type', 'stmt', 'desc'] as const) map[f] = pick(SYN[f], f === 'desc');
  // A file with only "Original description": it is the store text, not a second one.
  if (map.desc == null && map.stmt != null) { map.desc = map.stmt; map.stmt = null; }
  return map;
}

/** Cents from "$1,234.56", "(12.50)", "12.50-", "−12.50", "-12.5". "1.234,56" and an empty cell are null. */
export function parseAmount(s: string): number | null {
  let t = s.trim().replace(/\s/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  const [, lead, body, trail] = /^([-−+]?)\$?(.*?)([-−]?)$/.exec(t)!;
  if (lead === '-' || lead === '−') neg = !neg;
  if (trail) neg = !neg;
  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(body);
  if (!m) return null;
  const c = Number(m[1].replace(/,/g, '')) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
  return neg && c ? -c : c;
}

/** 'YYYY-MM-DD' from YYYY-MM-DD, M/D/YYYY, D/M/YYYY or M-D-YY (yy is 20yy); null for a day that is not on the calendar. */
export function parseDate(s: string, order: DateOrder): string | null {
  const t = s.trim();
  let y: number, mo: number, d: number;
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T].*)?$/.exec(t);
  if (iso) { y = +iso[1]; mo = +iso[2]; d = +iso[3]; } else {
    const m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4}|\d{2})$/.exec(t);
    if (!m || order === 'ymd') return null;
    [mo, d] = order === 'mdy' ? [+m[1], +m[2]] : [+m[2], +m[1]];
    y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** `table` holds the data rows (no header row). */
export function normalizeRows(table: string[][], map: ColumnMap, opts: { dateOrder?: DateOrder } = {}): { rows: CsvRowIn[]; rejected: number; dateOrder: DateOrder; dateAmbiguous: boolean } {
  const cell = (r: string[], i: number | null) => (i == null ? '' : (r[i] ?? '').trim());

  let dateOrder: DateOrder = opts.dateOrder ?? 'ymd';
  let dateAmbiguous = false;
  if (!opts.dateOrder && map.date != null) {
    const dates = table.map(r => cell(r, map.date)).filter(Boolean);
    if (!dates.every(d => /^\d{4}[-/]/.test(d))) {
      const parts = dates.filter(d => !/^\d{4}[-/]/.test(d)).map(d => d.split(/[-/]/).map(Number));
      if (parts.some(p => p[0] > 12)) dateOrder = 'dmy';
      else if (parts.some(p => p[1] > 12)) dateOrder = 'mdy';
      else { dateOrder = 'mdy'; dateAmbiguous = true; }
    }
  }

  const tokens = new Map<string, string>();   // the real account text stays in this map, in the browser
  const rows: CsvRowIn[] = [];
  let rejected = 0;
  for (const r of table) {
    const category = cell(r, map.category), desc = cell(r, map.desc);
    if (category === '' && desc === '') { rejected++; continue; }

    let date: string | null = null;
    if (map.date != null) { date = parseDate(cell(r, map.date), dateOrder); if (date == null) { rejected++; continue; } }

    let amountCents: number | null = null;
    if (map.amount != null) {
      const raw = cell(r, map.amount);
      amountCents = parseAmount(raw);
      if (amountCents == null) { rejected++; continue; }
      const type = cell(r, map.type);
      if (type && !/[-−()]/.test(raw)) {
        if (/debit|withdraw|expense|purchase|sale/i.test(type)) amountCents = -Math.abs(amountCents);
        else if (/credit|deposit|income|refund/i.test(type)) amountCents = Math.abs(amountCents);
      }
    } else if (map.debit != null || map.credit != null) {
      const debit = parseAmount(cell(r, map.debit)), credit = parseAmount(cell(r, map.credit));
      if (debit == null && credit == null) { rejected++; continue; }
      amountCents = Math.abs(credit ?? 0) - Math.abs(debit ?? 0);
    }

    const acct = cell(r, map.account);
    if (acct && !tokens.has(acct)) tokens.set(acct, `a${tokens.size}`);
    rows.push({
      date, amountCents, desc, stmt: map.stmt == null ? null : cell(r, map.stmt) || null, category,
      group: cell(r, map.group) || null, account: acct && tokens.size <= 10000 ? tokens.get(acct)! : null,
    });
  }
  return { rows, rejected, dateOrder, dateAmbiguous };
}

export function guessKind(name: string, signs: number[]): CatKind {
  if (/transfer|credit card payment|card payment|cc payment|^payments?$|reselling|business/i.test(name)) return 'excluded';
  if (/income|paycheck|payroll|salary|wage|bonus|interest|dividend|reimburse|deposit/i.test(name)) return 'income';
  if (signs.length >= 3 && signs.filter(s => s > 0).length / signs.length >= 0.8) return 'income';
  return 'spending';
}
