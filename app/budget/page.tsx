'use client';

import { useEffect, useState } from 'react';
import { laDay, nextMonth } from '@/lib/books/dates';
import { addMonthsClamped, prevMonth } from '@/lib/budget/dates';
import { api } from '@/app/books/ui';
import type { StatusPayload } from '@/lib/budget/types';
import BudgetShell from './BudgetShell';
import FeedPanel from './FeedPanel';
import SetupView from './SetupView';
import MonthView from './MonthView';
import ReviewView from './ReviewView';
import BillsView from './BillsView';
import OutlookView from './OutlookView';
import TrendsView from './TrendsView';

const TABS = [
  { key: 'month', label: 'Month' },
  { key: 'review', label: 'Review' },
  { key: 'bills', label: 'Bills' },
  { key: 'outlook', label: 'Outlook' },
  { key: 'trends', label: 'Trends' },
  { key: 'setup', label: 'Setup' },
] as const;
type TabKey = (typeof TABS)[number]['key'];

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export default function BudgetPage() {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [tab, setTab] = useState<TabKey>('month');
  const [tick, setTick] = useState(0);
  const today = laDay(new Date());
  const [month, setMonth] = useState(today.slice(0, 7));
  const [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    api<StatusPayload>('/api/budget/status').then(r => {
      if (!live) return;
      if (r.ok) { setStatus(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load the budget. Try again in a moment.');
    });
    return () => { live = false; };
  }, [tick]);
  useEffect(() => {
    const fromHash = () => {
      const h = location.hash.slice(1);
      if (TABS.some(t => t.key === h)) setTab(h as TabKey);
    };
    fromHash();
    addEventListener('hashchange', fromHash);
    return () => removeEventListener('hashchange', fromHash);
  }, []);

  const bump = () => setTick(t => t + 1);
  const pick = (k: TabKey) => { setTab(k); history.replaceState(null, '', `#${k}`); };

  async function turnOn() {
    const r = await api<StatusPayload>('/api/budget/status', 'POST', { enabled: true });
    if (r.ok) { setStatus(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not turn on Budget. Try again in a moment.');
  }

  if (!status) {
    return (
      <BudgetShell>
        {err ? (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-400">{err}</p>
            <button onClick={bump} className="min-h-11 rounded-md border border-gray-700 px-4 text-sm text-gray-100 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400">Try again</button>
          </div>
        ) : <p className="text-sm text-gray-400">Loading...</p>}
      </BudgetShell>
    );
  }

  if (!status.access) {
    return (
      <BudgetShell>
        <div className="space-y-3 rounded-md border border-gray-800 bg-gray-900 p-4">
          <h2 className="text-base font-semibold text-white">Turn on Budget</h2>
          <p className="text-sm text-gray-300">Budget sorts your bank charges into categories, sets monthly limits and shows whether you are ahead or behind. It never touches the books.</p>
          <button onClick={turnOn} className="min-h-11 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-blue-400">Turn on Budget</button>
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
        </div>
      </BudgetShell>
    );
  }

  const props = { month, today, tick, bump };
  const thisMonth = today.slice(0, 7);
  const earliest = addMonthsClamped(`${thisMonth}-01`, -11).slice(0, 7); // Trends shows 12 months

  const label = `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
  const step = 'min-h-11 min-w-11 rounded-md border border-gray-700 text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400';

  return (
    <BudgetShell>
      <div role="tablist" aria-label="Budget" className="grid grid-cols-3 gap-2 text-sm sm:flex">
        {TABS.map(t => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => pick(t.key)} className={`min-h-11 rounded-md border px-3 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === t.key ? 'border-blue-500 text-white bg-blue-950/40' : 'border-gray-700 text-gray-300 hover:text-white'}`}>{t.label}</button>
        ))}
      </div>
      {err && <p role="alert" className="text-sm text-red-400">{err} <button onClick={bump} className="min-h-11 underline focus-visible:outline-2 focus-visible:outline-blue-400">Try again</button></p>}
      {tab === 'trends' && (
        <div className="flex items-center gap-2">
          <button aria-label="Previous month" disabled={month <= earliest} onClick={() => setMonth(prevMonth(month))} className={`${step} disabled:opacity-40`}>&lt;</button>
          <span className="min-w-36 text-center text-sm text-gray-300">{label}</span>
          <button aria-label="Next month" disabled={month >= thisMonth} onClick={() => setMonth(nextMonth(month))} className={`${step} disabled:opacity-40`}>&gt;</button>
        </div>
      )}
      {(!status.connected || status.syncError) && tab !== 'setup' && <FeedPanel status={status} onChange={bump} />}
      {tab === 'month' && <MonthView {...props} />}
      {tab === 'review' && <ReviewView {...props} month={thisMonth} />}
      {tab === 'bills' && <BillsView {...props} />}
      {tab === 'outlook' && <OutlookView {...props} />}
      {tab === 'trends' && <TrendsView {...props} />}
      {tab === 'setup' && <SetupView {...props} status={status} onChange={bump} />}
    </BudgetShell>
  );
}
