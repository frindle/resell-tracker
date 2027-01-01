'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { laDay } from '@/lib/books/dates';
import { addMonthsClamped, monthsBetween } from '@/lib/budget/dates';
import type { Period } from '@/lib/budget/period';
import { api } from '@/app/books/ui';
import type { AssignResult, BooksAsk, BooksPlaced, CategoryRow, MonthPayload, ReviewPayload, StatusPayload } from '@/lib/budget/types';
import AiPurchase from './AiPurchase';
import BudgetShell from './BudgetShell';
import FeedPanel from './FeedPanel';
import SetupView from './SetupView';
import MonthView from './MonthView';
import ReviewView from './ReviewView';
import BillsView from './BillsView';
import OutlookView from './OutlookView';
import TrendsView from './TrendsView';
import TransactionsView from './TransactionsView';
import YearView from './YearView';
import TaxView from './TaxView';
import { FOCUS, LINK, MonthPick, PANEL, PeriodPick, plural, PRIMARY, QUIET, type AssignBody, type Tools } from './look';

const TABS = [
  { key: 'month', label: 'Month' },
  { key: 'year', label: 'Year' },
  { key: 'review', label: 'Review' },
  { key: 'transactions', label: 'Transactions' },
  { key: 'bills', label: 'Bills' },
  { key: 'outlook', label: 'Outlook' },
  { key: 'trends', label: 'Trends' },
  { key: 'taxes', label: 'Taxes' },
  { key: 'setup', label: 'Setup' },
] as const;
type TabKey = (typeof TABS)[number]['key'];

export default function BudgetPage() {
  const router = useRouter();
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [tab, setTab] = useState<TabKey>('month');
  const [tick, setTick] = useState(0);
  const today = laDay(new Date());
  const [month, setMonth] = useState(today.slice(0, 7));
  const [period, setPeriod] = useState<Period>('30d'); // what the Transactions tab lists
  const [err, setErr] = useState('');
  const [cats, setCats] = useState<CategoryRow[]>([]);
  const [data, setData] = useState<MonthPayload | null>(null);
  const [toSort, setToSort] = useState(0);
  const [undos, setUndos] = useState<{ text: string; undo: () => Promise<string | null> }[]>([]);
  const [undoErr, setUndoErr] = useState('');
  const [undoing, setUndoing] = useState(false);
  const [ask, setAsk] = useState<BooksAsk | null>(null);
  const tabs = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api<StatusPayload>('/api/budget/status').then(r => {
      if (!live) return;
      if (r.ok) setStatus(r.data); else setErr(r.data.error ?? 'Could not load the budget. Try again in a moment.');
    });
    return () => { live = false; };
  }, [tick]);
  const access = status?.access;
  useEffect(() => {
    if (!access) return;
    let live = true;
    api<{ categories: CategoryRow[] }>('/api/budget/categories').then(r => { if (live && r.ok) setCats(r.data.categories); });
    // Only the count of stores is used here, for the number on the Review tab.
    api<ReviewPayload>('/api/budget/review?limit=1').then(r => { if (live && r.ok) setToSort(r.data.totalGroups); });
    return () => { live = false; };
  }, [access, tick]);
  useEffect(() => {
    if (!access) return;
    let live = true;
    api<MonthPayload>(`/api/budget/month?month=${month}`).then(r => {
      if (!live) return;
      if (r.ok) { setData(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load this month. Try again in a moment.');
    });
    return () => { live = false; };
  }, [access, month, tick]);
  // On a phone the chosen tab can sit outside the strip.
  useEffect(() => { tabs.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [tab, access]);
  useEffect(() => {
    const fromHash = () => {
      const h = location.hash.slice(1);
      if (TABS.some(t => t.key === h)) setTab(h as TabKey);
    };
    fromHash();
    addEventListener('hashchange', fromHash);
    return () => removeEventListener('hashchange', fromHash);
  }, []);

  const bump = () => { setErr(''); setTick(t => t + 1); };
  const pick = (k: TabKey) => { setTab(k); history.replaceState(null, '', `#${k}`); };

  async function turnOn() {
    const r = await api<StatusPayload>('/api/budget/status', 'POST', { enabled: true });
    if (r.ok) { setStatus(r.data); setErr(''); router.refresh(); } else setErr(r.data.error ?? 'Could not turn on Budget. Try again in a moment.');
  }

  if (!status) {
    return (
      <BudgetShell>
        {err ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-400">{err}</p>
            <button onClick={bump} className={QUIET}>Try again</button>
          </div>
        ) : <p className="text-sm text-gray-400">Loading...</p>}
      </BudgetShell>
    );
  }

  if (!status.access) {
    return (
      <BudgetShell>
        <div className={`max-w-xl space-y-3 ${PANEL}`}>
          <h2 className="text-base font-semibold text-white">Turn on Budget</h2>
          <p className="text-sm text-gray-300">Budget sorts your bank charges into categories, sets monthly limits and shows whether you are ahead or behind. A charge Books has not placed yet is marked personal there when you give it a category.</p>
          <button onClick={turnOn} className={PRIMARY}>Turn on Budget</button>
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
        </div>
      </BudgetShell>
    );
  }

  const done: Tools['done'] = (text, undo) => { setUndos(u => [...u, { text, undo }]); setUndoErr(''); bump(); };
  async function assign(body: AssignBody): Promise<string | null> {
    const r = await api<AssignResult & { books: BooksPlaced }>('/api/budget/assign', 'POST', body);
    if (!r.ok) return r.data.error ?? 'Could not save. Try again.';
    const { changed, skipped, fromBooks, rule, undo, books } = r.data;
    const name = cats.find(c => c.id === body.categoryId)?.name;
    const what = body.parts ? 'Split the charge.' : name ? `${plural(changed, 'charge')} now in ${name}.` : `Removed the category from ${plural(changed, 'charge')}.`;
    done([what, books.personal > 0 && 'Marked personal in Books.', books.payouts > 0 && 'Marked as a Darkbloom payout in Books.', books.note, rule && 'New charges from this store will follow.', fromBooks > 0 && `${plural(fromBooks, 'charge')} already sorted by Books stayed as ${fromBooks === 1 ? 'it was' : 'they were'}.`, skipped > 0 && `${plural(skipped, 'charge')} did not fit and stayed as they were.`].filter(Boolean).join(' '), async () => {
      const u = await api('/api/budget/assign/undo', 'POST', { undo });
      return u.ok ? null : u.data.error ?? 'Could not undo. Try again.';
    });
    if (books.ask) setAsk(books.ask);
    return null;
  }
  const last = undos[undos.length - 1];
  async function undoLast() {
    setUndoing(true);
    const e = await last.undo();
    setUndoing(false);
    if (e) return setUndoErr(e);
    setUndoErr(''); setUndos(u => u.slice(0, -1)); bump();
  }

  const props = { month, today, tick, bump };
  const tools: Tools = { cats, assign, done };
  const thisMonth = today.slice(0, 7);
  const first = tab === 'trends' ? addMonthsClamped(`${thisMonth}-01`, -11).slice(0, 7) : data?.firstDataMonth ?? month; // Trends shows 12 months
  const months = monthsBetween(first < thisMonth ? first : thisMonth, thisMonth);
  const picker = tab === 'transactions' ? <PeriodPick period={period} months={months} onPick={setPeriod} />
    : (tab === 'month' || tab === 'trends') && <MonthPick month={month} months={months} onPick={setMonth} />;

  return (
    <BudgetShell side={picker}>
      <div ref={tabs} role="tablist" aria-label="Budget" className="-mx-4 flex overflow-x-auto border-b border-gray-800 px-4 sm:mx-0 sm:px-0 [scrollbar-width:none]">
        {TABS.map(t => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => pick(t.key)}
            className={`-mb-px flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-3 text-sm focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === t.key ? 'border-blue-500 font-medium text-white' : 'border-transparent text-gray-400 hover:text-white'}`}>
            {t.label}
            {t.key === 'review' && toSort > 0 && <span aria-label={`${plural(toSort, 'store')} to sort`} className="rounded-full bg-gray-800 px-2 text-xs leading-5 text-gray-200">{toSort}</span>}
          </button>
        ))}
      </div>
      {err && <p role="alert" className="text-sm text-red-400">{err} <button onClick={bump} className={`min-h-11 ${LINK}`}>Try again</button></p>}
      {(!status.connected || status.syncError) && tab !== 'setup' && <FeedPanel status={status} onChange={bump} />}
      {tab === 'month' && (data ? <MonthView {...props} data={data} tools={tools} go={k => { if (k === 'transactions') setPeriod(month); pick(k); }} /> : !err && <p className="text-sm text-gray-400">Loading...</p>)}
      {tab === 'year' && <YearView {...props} tools={tools} />}
      {tab === 'review' && <ReviewView {...props} month={thisMonth} tools={tools} />}
      {ask && <AiPurchase key={ask.txnId} ask={ask} done={done} onClose={() => setAsk(null)} />}
      {tab === 'transactions' && <TransactionsView {...props} period={period} tools={tools} />}
      {tab === 'bills' && <BillsView {...props} tools={tools} />}
      {tab === 'outlook' && <OutlookView {...props} />}
      {tab === 'trends' && <TrendsView {...props} />}
      {tab === 'taxes' && <TaxView {...props} />}
      {tab === 'setup' && <SetupView {...props} status={status} onChange={bump} />}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-40 flex justify-center px-4">
        {last && (
          <div className="pointer-events-auto flex max-w-xl items-center gap-4 rounded-lg border border-gray-600 bg-gray-800 py-1 pl-4 pr-2 text-sm text-white shadow-2xl">
            <p className="py-2">{undoErr || last.text}</p>
            <button disabled={undoing} onClick={undoLast} className={`min-h-11 shrink-0 font-medium text-blue-300 hover:text-blue-200 disabled:opacity-50 ${FOCUS}`}>Undo</button>
            <button aria-label="Hide this message" onClick={() => { setUndos([]); setUndoErr(''); }} className={`grid size-11 shrink-0 place-items-center text-gray-400 hover:text-white ${FOCUS}`}>
              <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </button>
          </div>
        )}
      </div>
    </BudgetShell>
  );
}
