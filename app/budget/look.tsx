import { PERIODS, type Period } from '@/lib/budget/period';
import type { Cadence, CategoryRow, CatKind } from '@/lib/budget/types';

export const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400';
export const PRIMARY = `min-h-11 rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50 ${FOCUS}`;
export const QUIET = `min-h-11 rounded-md border border-gray-700 px-3 text-sm text-gray-100 hover:border-gray-500 hover:bg-gray-800 disabled:opacity-50 ${FOCUS}`;
export const LINK = `text-sm text-gray-200 underline decoration-gray-600 underline-offset-4 hover:decoration-gray-200 disabled:opacity-50 ${FOCUS}`;
export const PANEL = 'rounded-xl bg-gray-900 p-4 sm:p-5';

export const monthName = (m: string, style: 'long' | 'short' = 'long') => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-US', { month: style, year: 'numeric', timeZone: 'UTC' });
export const monthOnly = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
export const shortDay = (d: string, today: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC', ...(d.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }) });
/** Whole dollars, for headlines and rows. Exact cents stay in the charge lists. */
export const dollars = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
/** '' is null (no amount), anything that is not a plain amount is undefined. */
export function toCents(s: string): number | null | undefined {
  const t = s.replace(/[$,\s]/g, '');
  if (!t) return null;
  return /^(\d+\.?\d{0,2}|\.\d{1,2})$/.test(t) ? Math.round(Number(t) * 100) : undefined;
}

const GREY = '#8b95a5';
/** The seven colours pass the chart colour check on the gray-900 panel. Red is never here: red means over the limit. */
const HUE = { home: '#338ced', food: '#e76624', move: '#00a888', shop: '#d28e05', health: '#0aac23', fun: '#e24d8b', money: '#9887ef' };
const ICON = {
  house: 'M4 11 12 4l8 7M6 9.5V20h12V9.5M10 20v-6h4v6',
  bolt: 'M13 3 5 14h6l-1 7 8-11h-6l1-7Z',
  signal: 'M4 9.5a12 12 0 0 1 16 0M7 13a7.5 7.5 0 0 1 10 0M10 16.5a3 3 0 0 1 4 0M12 20h.01',
  wrench: 'M14.5 6.5a4 4 0 0 1 5-1l-2.7 2.7 1 1L20.5 6.5a4 4 0 0 1-5.5 5L8 18.5a1.8 1.8 0 0 1-2.5-2.5l7-7a4 4 0 0 1 2-2.5Z',
  basket: 'M4 10h16l-1.5 9h-13L4 10ZM8 10l3-6M16 10l-3-6M10 13.5v2.5M14 13.5v2.5',
  fork: 'M7 4v5a2 2 0 0 0 4 0V4M9 11v9M9 4v4M16 20v-7M16 13c-1.5 0-2-2-2-4.5S15 4 16 4v9Z',
  car: 'M4 16v-3l2-5.5h12l2 5.5v3H4ZM4 13h16M6 16v2.5M18 16v2.5M7.5 14.5h.01M16.5 14.5h.01',
  bag: 'M6 8h12l1 12H5L6 8ZM9 8V7a3 3 0 0 1 6 0v1',
  repeat: 'M5 11V9.5A2.5 2.5 0 0 1 7.5 7H19M16 4l3 3-3 3M19 13v1.5a2.5 2.5 0 0 1-2.5 2.5H5M8 20l-3-3 3-3',
  heart: 'M12 19.5 5 12.5a4.2 4.2 0 0 1 6-6l1 1 1-1a4.2 4.2 0 0 1 6 6l-7 7Z',
  dumbbell: 'M8 12h8M6 8v8M3.5 10v4M18 8v8M20.5 10v4',
  ticket: 'M4 8h16v3a1.5 1.5 0 0 0 0 3v3H4v-3a1.5 1.5 0 0 0 0-3V8ZM14 8v9',
  plane: 'M11 13 4 10l1.5-1.5L13 9l4-4c1-1 2.5-1.5 3-1s0 2-1 3l-4 4 .5 7.5L14 20l-3-7Zm0 0-4 4M5 16.5 7.5 19',
  gift: 'M5 12h14v8H5v-8ZM4 8h16v4H4V8ZM12 8v12M12 8C9 8 7.5 7 7.5 5.7S10 4 12 8c2-4 4.5-3.6 4.5-2.3S15 8 12 8Z',
  shield: 'M12 4 5 6.5V12c0 4 3 6.8 7 8 4-1.2 7-4 7-8V6.5L12 4Z',
  percent: 'M6 18 18 6M7.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM16.5 18a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  note: 'M3.5 7h17v10h-17V7ZM12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM6.5 12h.01M17.5 12h.01',
  book: 'M12 7c-2-1.5-4.5-2-8-2v13c3.5 0 6 .5 8 2 2-1.5 4.5-2 8-2V5c-3.5 0-6 .5-8 2ZM12 7v13',
  paw: 'M12 12.5c-2.5 0-4.5 2.5-4.5 4.5 0 1.5 1 2.5 2.5 2.5.8 0 1.3-.4 2-.4s1.2.4 2 .4c1.5 0 2.5-1 2.5-2.5 0-2-2-4.5-4.5-4.5ZM6 11.5h.01M9.5 7.5h.01M14.5 7.5h.01M18 11.5h.01',
  swap: 'M5 9h14M16 6l3 3-3 3M19 15H5M8 12l-3 3 3 3',
  card: 'M3.5 6.5h17v11h-17v-11ZM3.5 10.5h17M7 14.5h3',
  drop: 'M12 4c3 4 5.5 6.5 5.5 10a5.5 5.5 0 0 1-11 0C6.5 10.5 9 8 12 4Z',
  tag: 'M4 12V5h7l9 9-6.5 6.5L4 12ZM8 9h.01',
};
type Look = [RegExp, keyof typeof ICON, string];
/** First match wins, on the category's own name and then on its group. Generic words only. */
const NAMES: Look[] = [
  [/transfer/i, 'swap', GREY],
  [/card pay|credit card/i, 'card', GREY],
  [/insur/i, 'shield', HUE.money],
  [/grocer|supermarket/i, 'basket', HUE.food],
  [/dining|restaurant|coffee|drink|\bbars?\b|food/i, 'fork', HUE.food],
  [/internet|phone|cable|mobile/i, 'signal', HUE.home],
  [/upkeep|repair|mainten|garden|furnish/i, 'wrench', HUE.home],
  [/utilit|electric|energy|water|\bbills?\b/i, 'bolt', HUE.home],
  [/rent\b|mortgage|housing|home|household/i, 'house', HUE.home],
  [/fuel|\bgas\b|\bcars?\b|auto|vehicle|parking|transit|transport|commut/i, 'car', HUE.move],
  [/travel|flight|hotel|vacation/i, 'plane', HUE.fun],
  [/subscri|stream|software/i, 'repeat', HUE.shop],
  [/personal care|beauty|hair/i, 'drop', HUE.health],
  [/gym|fitness|sport/i, 'dumbbell', HUE.health],
  [/medical|health|doctor|dent|pharm/i, 'heart', HUE.health],
  [/\bpets?\b|\bvet\b/i, 'paw', HUE.move],
  [/child|kids?\b|school|educat|tuition/i, 'book', HUE.money],
  [/gift|donat|charit/i, 'gift', HUE.fun],
  [/entertain|movie|music|game|hobb|\bfun\b/i, 'ticket', HUE.fun],
  [/shop|cloth/i, 'bag', HUE.shop],
  [/interest|fees?\b|tax/i, 'percent', HUE.money],
  [/\bpay\b|salary|paycheck|wage|income/i, 'note', HUE.health],
];

export function look(c: { name: string; groupName: string; kind?: CatKind }): { d: string; hue: string } {
  const hit = NAMES.find(([re]) => re.test(c.name)) ?? NAMES.find(([re]) => re.test(c.groupName));
  return { d: ICON[hit?.[1] ?? 'tag'], hue: c.kind === 'excluded' ? GREY : hit?.[2] ?? GREY };
}

/** The coloured tile in front of a category. Decoration only: the name is always next to it. */
export function CatIcon({ cat, small }: { cat: { name: string; groupName: string; kind?: CatKind } | null; small?: boolean }) {
  const { d, hue } = cat ? look(cat) : { d: 'M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.7M12 17h.01', hue: GREY };
  return (
    <span aria-hidden className={`grid shrink-0 place-items-center ${small ? 'size-6 rounded-md' : 'size-9 rounded-lg'}`} style={{ color: hue, backgroundColor: `${hue}26` }}>
      <svg viewBox="0 0 24 24" className={small ? 'size-4' : 'size-5'} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
    </span>
  );
}

export function Chevron({ open }: { open: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={`size-5 shrink-0 text-gray-500 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d="m9 6 6 6-6 6" /></svg>
  );
}

/** Back, month name, forward. The name is a list when there are months to jump to. */
export function MonthPick({ month, months, onPick }: { month: string; months: string[]; onPick: (m: string) => void }) {
  const at = months.indexOf(month);
  const step = (to: number, label: string, d: string) => (
    <button aria-label={label} disabled={at < 0 || !months[to]} onClick={() => onPick(months[to])} className={`grid size-11 place-items-center rounded-md text-gray-300 hover:bg-gray-800 hover:text-white disabled:opacity-30 ${FOCUS}`}>
      <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round"><path d={d} /></svg>
    </button>
  );
  return (
    <div className="flex items-center">
      {step(at - 1, 'Month before', 'm15 6-6 6 6 6')}
      <select aria-label="Month" value={month} onChange={e => onPick(e.target.value)} className={`min-h-11 rounded-md bg-gray-950 px-1 text-center text-base font-medium text-white hover:bg-gray-800 ${FOCUS}`}>
        {(at < 0 ? [month, ...months] : months).map(m => <option key={m} value={m}>{monthName(m)}</option>)}
      </select>
      {step(at + 1, 'Month after', 'm9 6 6 6-6 6')}
    </div>
  );
}

/** The days the Transactions tab lists: a usual stretch, or any one month. */
export function PeriodPick({ period, months, onPick }: { period: Period; months: string[]; onPick: (p: Period) => void }) {
  return (
    <select aria-label="Days to show" value={period} onChange={e => onPick(e.target.value)} className={`min-h-11 rounded-md bg-gray-950 px-1 text-base font-medium text-white hover:bg-gray-800 ${FOCUS}`}>
      {PERIODS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      <optgroup label="One month">{[...months].reverse().map(m => <option key={m} value={m}>{monthName(m)}</option>)}</optgroup>
    </select>
  );
}

/** What the page hands to every view that can change something. Each change can be undone from the bar at the bottom. */
export type AssignBody = { txnIds?: number[]; key?: string; categoryId: number | null; always?: boolean; parts?: { categoryId: number; amountCents: number | null; hidden: boolean; date: string }[] };
export const CAD: Record<Cadence, string> = { weekly: 'Weekly', biweekly: 'Every two weeks', semimonthly: 'Twice a month', monthly: 'Monthly', quarterly: 'Every three months', yearly: 'Yearly' };

export type Tools = {
  cats: CategoryRow[];
  /** Saves a category choice. Returns the error in plain words, or null when it worked. */
  assign: (body: AssignBody) => Promise<string | null>;
  /** Reports a finished change and how to take it back (undo returns an error or null). */
  done: (text: string, undo: () => Promise<string | null>) => void;
};
