'use client';

import { useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import { MonthColumns, SERIES } from '@/components/charts';
import type { TrendsPayload } from '@/lib/budget/trends';
import type { ViewProps } from '@/lib/budget/types';
import { dollars, PANEL } from './look';

const label = (m: string, i: number) => new Date(`${m}-01T12:00:00`).toLocaleString('en-US', { month: 'short', ...(i === 0 || m.endsWith('-01') ? { year: '2-digit' as const } : {}) });

export default function TrendsView({ month, tick }: ViewProps) {
  const [data, setData] = useState<TrendsPayload | null>(null);
  const [err, setErr] = useState('');
  const [pick, setPick] = useState('all');

  useEffect(() => {
    let live = true;
    api<TrendsPayload>('/api/budget/trends?months=12')
      .then(r => { if (!live) return; if (r.ok) { setData(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load trends.'); })
      .catch(() => { if (live) setErr('Could not reach the server. Try again in a moment.'); });
    return () => { live = false; };
  }, [tick]);

  if (err && !data) return <p role="alert" className="text-sm text-red-400">{err}</p>;
  if (!data) return <p className="text-sm text-gray-400">Loading...</p>;
  if (data.monthsOfData === 0) return <p className="text-sm text-gray-300">No transactions yet. Trends appear once your bank rows are in.</p>;

  const one = data.series.find(s => String(s.categoryId) === pick);
  const spendValues = one ? one.byMonth : data.totalByMonth;
  const spendName = one ? one.name : 'All spending';
  const months = data.months.map((m, i) => ({ key: m, label: label(m, i) }));

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {err && <p role="alert" className="text-sm text-red-400 lg:col-span-2">{err}</p>}
      <p className="text-sm text-gray-400 lg:col-span-2">{data.monthsOfData === 1 ? '1 month so far' : `${data.monthsOfData} months so far`}. This month is not finished.</p>

      <section className={`min-w-0 space-y-3 ${PANEL}`}>
        <label className="flex flex-wrap items-center gap-2 text-sm text-gray-300" htmlFor="trend-category">Show
          <select id="trend-category" className="input min-h-11 w-auto" value={pick} onChange={e => setPick(e.target.value)}>
            <option value="all">All spending</option>
            {data.series.map(s => <option key={s.categoryId} value={s.categoryId}>{s.name}</option>)}
          </select>
        </label>
        <MonthColumns title={`${spendName} by month`} format={money} selectedKey={data.months.includes(month) ? month : undefined} series={[{ name: spendName, color: SERIES.spending }]} months={months.map((m, i) => ({ ...m, values: [spendValues[i]] }))} />
      </section>

      <section className={`min-w-0 ${PANEL}`}>
        <MonthColumns title="Income and spending by month" format={money} series={[{ name: 'Spending', color: SERIES.spending }, { name: 'Income', color: SERIES.income }]} months={months.map((m, i) => ({ ...m, values: [data.totalByMonth[i], data.incomeByMonth[i]] }))} />
      </section>

      <section className="lg:col-span-2">
        <h2 className="border-b border-gray-800 pb-2 text-lg font-medium text-white">What changed last month</h2>
        {data.changes.length === 0 ? <p className="pt-3 text-sm text-gray-400">Nothing moved much, or there are not two full months before this one yet.</p> : (
          <ul className="divide-y divide-gray-900">
            {data.changes.map(c => (
              <li key={c.categoryId} className="flex flex-wrap items-baseline justify-between gap-x-4 py-3">
                <span className="text-base text-white">{c.name}</span>
                <span className={`text-base tabular-nums ${c.deltaCents > 0 ? 'text-amber-300' : 'text-emerald-300'}`}>{c.deltaCents > 0 ? 'Up' : 'Down'} {dollars(Math.abs(c.deltaCents))}{c.pct != null ? ` (${Math.abs(c.pct)}%)` : ''}</span>
                <span className="w-full text-sm tabular-nums text-gray-400">{dollars(c.lastMonthCents)} last month, usually {dollars(c.avgPriorCents)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
