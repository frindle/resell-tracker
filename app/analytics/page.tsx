'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { centsPerPoint, type PeriodKey } from '@/lib/analytics';
import { mergeBloomMonthly, bloomDisplay, type BloomPart } from '@/lib/analyticsBloom';
import { OWED_COLUMNS, type OwedCell, type OwedColumn } from '@/lib/owedByGroup';
import type { OwedResponse } from '@/lib/owedByGroupDb';

const PERIOD_LABELS: Record<PeriodKey, string> = {
  current_month:   'This Month',
  last_month:      'Last Month',
  current_quarter: 'This Quarter',
  last_quarter:    'Last Quarter',
  ytd:             'Year to Date',
  last_year:       'Last Year',
};

const PERIODS = Object.keys(PERIOD_LABELS) as PeriodKey[];

type Stats = { revenue: number; cost: number; cashback: number; profit: number; orderCount: number; miles: number; milesByProgram: Record<string, number>; costcoCash: number; pointCost: number; pointCostByProgram: Record<string, number>; loanInterest: number };
type PeriodResult = { period: PeriodKey; label: string; range: { start: string; end: string }; current: Stats; comparison: Stats };
type MonthBucket = { month: string; revenue: number; cost: number; cashback: number; interest: number; profit: number; miles: number; count: number; bloomNet?: number; bloomToDate?: boolean; combined?: number };

const MULTI_MONTH_PERIODS = new Set<PeriodKey>(['current_quarter', 'last_quarter', 'ytd', 'last_year']);

// [label, current, prior, how to format, true when lower is better]
type RowFormat = [string, number, number, 'currency' | 'int' | 'cpp', boolean];

function fmt(n: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
}

function fmtExact(n: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

// Cents per point. Negative is the good case (the spend turned a profit, so
// the points were free and then some) -- shown as-is rather than clamped or
// hidden, because clamping would bury exactly the result worth seeing.
function fmtCpp(n: number | null) {
  if (n === null || !Number.isFinite(n)) return '—';
  return `${n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}¢/pt`;
}

function pct(current: number, prior: number) {
  if (!prior) return null;
  return ((current - prior) / Math.abs(prior)) * 100;
}

function Delta({ current, prior }: { current: number; prior: number }) {
  const p = pct(current, prior);
  if (p === null) return <span className="text-gray-600 text-xs">no prior data</span>;
  const up = p >= 0;
  return (
    <span className={`text-xs font-medium ${up ? 'text-green-400' : 'text-red-400'}`}>
      {up ? '▲' : '▼'} {Math.abs(p).toFixed(1)}% vs prior year
    </span>
  );
}

function StatCard({ label, value, prior, accent }: { label: string; value: number; prior: number; accent?: boolean }) {
  return (
    <div className={`rounded-lg border p-4 space-y-1 ${accent ? 'border-blue-700 bg-blue-950/30' : 'border-gray-800 bg-gray-900/40'}`}>
      <p className="text-gray-400 text-xs uppercase tracking-wide">{label}</p>
      <p className={`text-2xl font-bold ${accent ? 'text-blue-300' : 'text-white'}`}>{fmt(value)}</p>
      <div className="flex items-center gap-2">
        <Delta current={value} prior={prior} />
        {prior !== 0 && (
          <span className="text-gray-600 text-xs">(prior: {fmt(prior)})</span>
        )}
      </div>
    </div>
  );
}

const OWED_LABELS: Record<OwedColumn | 'total', string> = {
  received: 'Received by group', delivered: 'Delivered', transit: 'In transit', overdue: 'Overdue', partial: 'Partly paid', total: 'Total',
};

function OwedCellView({ cell, bold }: { cell: OwedCell; bold?: boolean }) {
  if (!cell.count) return <span className="text-gray-700">—</span>;
  return (
    <span className={bold ? 'font-medium text-white' : 'text-gray-300'}>
      {cell.count} · {fmtExact(cell.amount)}
      {cell.noAmount > 0 && <span className="block text-[10px] text-amber-500">{cell.noAmount} with no amount</span>}
    </span>
  );
}

// What each buying group still owes, over every open order (not the period buttons). Same status logic as the Orders badges.
function OwedPanel({ owed }: { owed: OwedResponse | null | 'failed' }) {
  if (owed === 'failed') return <p className="text-xs text-amber-400">Owed by group could not be loaded.</p>;
  if (!owed) return <p className="text-xs text-gray-500">Loading owed by group…</p>;
  if (!owed.rows.length && !owed.short.count) return null;
  return (
    <div className="rounded-lg border border-gray-800 overflow-hidden">
      <div className="px-4 py-2 bg-gray-900 flex items-baseline justify-between gap-2">
        <p className="text-gray-300 text-sm font-medium">Owed by group <span className="text-gray-500 text-xs font-normal">all open orders, not the period</span></p>
        <Link href="/orders?status=pending,overdue,partial" className="text-xs text-blue-400 hover:underline">Open orders</Link>
      </div>
      {owed.deliveryUnread && <p className="px-4 py-2 text-xs text-amber-400">Delivery status could not be read just now, so pending orders are all shown under In transit.</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-gray-400 text-xs uppercase">
            <tr>
              <th className="px-4 py-2 text-left">Group</th>
              {[...OWED_COLUMNS, 'total' as const].map(c => <th key={c} className="px-3 py-2 text-right whitespace-nowrap">{OWED_LABELS[c]}</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800">
            {owed.rows.map(r => (
              <tr key={r.group} className="hover:bg-gray-900/40">
                <td className="px-4 py-1.5 text-gray-300 whitespace-nowrap">{r.group}</td>
                {OWED_COLUMNS.map(c => <td key={c} className="px-3 py-1.5 text-right whitespace-nowrap"><OwedCellView cell={r[c]} /></td>)}
                <td className="px-3 py-1.5 text-right whitespace-nowrap"><OwedCellView cell={r.total} bold /></td>
              </tr>
            ))}
            <tr className="bg-gray-900/60">
              <td className="px-4 py-1.5 font-medium text-white">All groups</td>
              {OWED_COLUMNS.map(c => <td key={c} className="px-3 py-1.5 text-right whitespace-nowrap"><OwedCellView cell={owed.totals[c]} /></td>)}
              <td className="px-3 py-1.5 text-right whitespace-nowrap"><OwedCellView cell={owed.totals.total} bold /></td>
            </tr>
          </tbody>
        </table>
      </div>
      {owed.short.count > 0 && (
        <p className="px-4 py-2 text-xs text-gray-500">{owed.short.count} short-paid order{owed.short.count === 1 ? '' : 's'} ({fmtExact(owed.short.amount)} paid short) are finished and not counted as owed.</p>
      )}
    </div>
  );
}

function fmtShort(n: number) {
  const abs = Math.abs(n);
  const s = abs >= 1000 ? `$${(abs / 1000).toFixed(1)}k` : `$${abs.toFixed(0)}`;
  return n < 0 ? `-${s}` : s;
}

// Simple CSS bar chart — no external deps
function MonthChart({ months, title }: { months: MonthBucket[]; title?: string }) {
  if (!months.length) return null;
  const maxProfit = Math.max(...months.map(m => Math.abs(m.profit)), 1);

  return (
    <div className="space-y-2">
      <p className="text-sm font-medium text-gray-300">{title ?? 'Monthly Profit — last 12 months'}</p>
      <div className="flex items-end gap-1" style={{ height: '160px' }}>
        {months.map(m => {
          const h = Math.round((Math.abs(m.profit) / maxProfit) * 72);
          const pos = m.profit >= 0;
          const mon = new Date(m.month + '-02').toLocaleString('default', { month: 'short' });
          return (
            <div key={m.month} className="flex-1 flex flex-col items-center justify-end gap-0.5 group" title={`${m.month}: ${fmtExact(m.profit)} profit, ${m.count} orders`}>
              <span className={`text-xs font-medium leading-none ${pos ? 'text-blue-400' : 'text-red-400'}`} style={{ fontSize: '10px' }}>
                {fmtShort(m.profit)}
              </span>
              <div
                className={`w-full rounded-t transition-all ${pos ? 'bg-blue-600 group-hover:bg-blue-500' : 'bg-red-700 group-hover:bg-red-600'}`}
                style={{ height: `${Math.max(h, 3)}px` }}
              />
              <span className="text-gray-500 leading-none" style={{ fontSize: '10px' }}>{mon}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MonthBreakdown({ months, label }: { months: MonthBucket[]; label: string }) {
  if (months.length < 2) return null;
  const maxVal = Math.max(...months.flatMap(m => [m.revenue, m.cost]), 1);

  return (
    <div className="space-y-3">
      <p className="text-sm font-medium text-gray-300">Monthly Breakdown — {label}</p>
      <div className="flex items-end gap-2">
        {months.map(m => {
          const rh = Math.round((m.revenue / maxVal) * 100);
          const ch = Math.round((m.cost / maxVal) * 100);
          const mon = new Date(m.month + '-02').toLocaleString('default', { month: 'short', year: months.length > 6 ? '2-digit' : undefined });
          return (
            <div key={m.month} className="flex-1 space-y-1" title={`${m.month}\nRevenue: ${fmtExact(m.revenue)}\nCost: ${fmtExact(m.cost)}\nProfit: ${fmtExact(m.profit)}\nOrders: ${m.count}`}>
              <div className="flex items-end gap-0.5" style={{ height: '100px' }}>
                <div className="flex-1 flex flex-col justify-end">
                  <div className="w-full rounded-t bg-emerald-700/70" style={{ height: `${Math.max(rh, 2)}px` }} />
                </div>
                <div className="flex-1 flex flex-col justify-end">
                  <div className="w-full rounded-t bg-red-800/70" style={{ height: `${Math.max(ch, 2)}px` }} />
                </div>
              </div>
              <p className="text-center text-gray-500 leading-none" style={{ fontSize: '9px' }}>{mon}</p>
            </div>
          );
        })}
      </div>
      <div className="flex gap-4 text-xs text-gray-500">
        <span><span className="inline-block w-2 h-2 rounded-sm bg-emerald-700/70 mr-1" />Revenue</span>
        <span><span className="inline-block w-2 h-2 rounded-sm bg-red-800/70 mr-1" />Cost</span>
      </div>
    </div>
  );
}

export default function AnalyticsPage() {
  // The reselling figures load at once; Bloom Ledger is read live and slow, so it comes from its own request and fills in later.
  const [data, setData] = useState<{ periods: PeriodResult[]; monthly: MonthBucket[]; bloomPossible?: boolean; storedInvoiceCount?: number } | null>(null);
  const [bloom, setBloom] = useState<BloomPart | null>(null);
  const [bloomFailed, setBloomFailed] = useState(false);
  const [owed, setOwed] = useState<OwedResponse | null | 'failed'>(null);
  const [dataFailed, setDataFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [activePeriod, setActivePeriod] = useState<PeriodKey>('current_month');

  // Any failed read (non-2xx, network error, proxy timeout) lands in bloomFailed; the retry button runs this again.
  const loadBloom = useCallback(() => {
    fetch('/api/analytics/bloom')
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(setBloom)
      .catch(() => setBloomFailed(true));
  }, []);

  useEffect(() => {
    fetch('/api/analytics')
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(setData)
      .catch(() => setDataFailed(true))
      .finally(() => setLoading(false));
    fetch('/api/analytics/owed')
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then(setOwed)
      .catch(() => setOwed('failed'));
    loadBloom();
  }, [loadBloom]);

  const active = data?.periods.find(p => p.period === activePeriod);
  const bloomShown = bloomDisplay(bloom, bloomFailed, activePeriod).state;
  const bloomLoading = bloomShown === 'loading';
  // The Bloom request itself failed: no Bloom or Combined dollar figure is shown until a read succeeds (never a $0).
  const bloomFetchFailed = bloomShown === 'failed';
  const bloomState = bloom?.bloomStatus.state;
  const bloomInvoiceCount = bloom ? bloom.bloomInvoiceCount : (data?.storedInvoiceCount ?? 0);
  const activeBloom = bloom?.periods.find(p => p.period === activePeriod)?.bloom;
  // Reselling rows joined with Bloom once it has answered (the same combined figure as always).
  const monthly = data?.monthly
    ? (bloom ? mergeBloomMonthly(data.monthly, bloom.months, month => ({ month, revenue: 0, cost: 0, cashback: 0, interest: 0, profit: 0, miles: 0, count: 0 })) as MonthBucket[] : data.monthly)
    : undefined;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Profit Analytics</h1>
        <p className="text-gray-400 text-sm mt-1">All figures include cashback. Profit = Sale − Cost − Shipping + Cashback − loan interest and fees (counted on the date they post).</p>
        <p className="text-gray-500 text-xs mt-1">Cost/pt = what the points cost after resale and cashback (−Profit ÷ points earned), in cents. Negative means the spend made money, so the points were free.</p>
      </div>

      {dataFailed && <p className="text-sm text-amber-400">Analytics could not be loaded. Reload the page to try again.</p>}

      {/* Period selector */}
      <div className="flex flex-wrap gap-2">
        {PERIODS.map(p => (
          <button key={p} onClick={() => setActivePeriod(p)}
            className={`text-sm px-3 py-1.5 rounded-md transition-colors ${
              activePeriod === p
                ? 'bg-blue-600 text-white'
                : 'bg-gray-800 text-gray-400 hover:text-white hover:bg-gray-700'
            }`}>
            {PERIOD_LABELS[p]}
          </button>
        ))}
      </div>

      {loading && <div className="text-gray-500 text-sm py-8 text-center">Loading…</div>}

      {active && (
        <>
          {/* Key metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-none xl:grid-flow-col xl:auto-cols-fr gap-3">
            <StatCard accent label="Profit" value={active.current.profit} prior={active.comparison.profit} />
            <StatCard label="Revenue" value={active.current.revenue} prior={active.comparison.revenue} />
            <StatCard label="Cost" value={active.current.cost} prior={active.comparison.cost} />
            <StatCard label="Cashback" value={active.current.cashback} prior={active.comparison.cashback} />
            <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-4 space-y-1">
              <p className="text-gray-400 text-xs uppercase tracking-wide">Orders</p>
              <p className="text-2xl font-bold text-white">{active.current.orderCount}</p>
              <Delta current={active.current.orderCount} prior={active.comparison.orderCount} />
            </div>
            {(active.current.costcoCash > 0 || active.comparison.costcoCash > 0) && (
              <div className="rounded-lg border border-purple-900/50 bg-purple-950/20 p-4 space-y-0.5" title="Costco Executive reward, counted like points and kept out of profit">
                <p className="text-gray-400 text-xs uppercase tracking-wide">Costco Cash</p>
                <p className="text-purple-300 font-bold text-2xl">{fmtExact(active.current.costcoCash)}</p>
              </div>
            )}
            {active.current.miles > 0 && (() => {
              const programs = Object.entries(active.current.milesByProgram)
                .sort(([, a], [, b]) => b - a)
                .slice(0, 3);
              return (
                <div className="rounded-lg border border-purple-900/50 bg-purple-950/20 p-4 space-y-0.5">
                  <p className="text-gray-400 text-xs uppercase tracking-wide">Est. Miles / Pts</p>
                  {programs.length > 0 ? programs.map(([prog, pts]) => (
                    <div key={prog} className="space-y-0.25">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-gray-400 text-xs truncate">{prog}</span>
                        <span className="text-purple-300 font-semibold text-sm shrink-0">{pts.toLocaleString()}</span>
                      </div>
                      {/* Cost per point sits under the points it belongs to, from the
                          same PeriodStats the points came from, so the pair can never
                          be computed over different sets of orders. */}
                      <p className="text-right text-xs text-gray-500 leading-none">{fmtCpp(centsPerPoint(active.current.pointCostByProgram[prog] ?? 0, pts))}</p>
                    </div>
                  )) : (
                    <>
                      <p className="text-purple-300 font-bold text-2xl">{active.current.miles.toLocaleString()}</p>
                      <p className="text-right text-xs text-gray-500 leading-none">{fmtCpp(centsPerPoint(active.current.pointCost, active.current.miles))}</p>
                    </>
                  )}
                </div>
              );
            })()}
          </div>
        </>
      )}

      {/* Below the period's stat cards; it covers every open order, whatever the period. */}
      <OwedPanel owed={owed} />

      {active && (
        <>
          {/* Side hustles: reselling, Bloom Ledger (monthly invoices) and the combined total, with the per-source split */}
          {(!!data?.bloomPossible || !!bloomInvoiceCount || (!bloomFetchFailed && !!bloomState && bloomState !== 'off' && bloomState !== 'ok')) && (activeBloom || bloomLoading || bloomFetchFailed) && (() => {
            const b = activeBloom?.current ?? { grossCents: 0, otherIncomeCents: 0, feesCents: 0, costsCents: 0, netCents: 0, months: 0, toDate: 0 };
            // A failed read is never shown as $0: dashes when there is nothing to show, "as of" when it is an older figure.
            const bloomDown = bloomState === 'unavailable' && !bloomInvoiceCount;
            const asOf = bloom?.bloomStatus.asOf ? new Date(bloom.bloomStatus.asOf).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null;
            const bloomNote = bloomState === 'stale' ? `Bloom Ledger could not be read just now. Its live month is shown as of ${asOf ?? 'an earlier read'}.`
              : bloomState === 'unavailable' ? 'Bloom Ledger could not be read just now, so its live month is left out rather than counted as $0.'
              : bloomState === 'none' ? 'Bloom Ledger reports no earnings yet.' : '';
            const bRev = (b.grossCents + b.otherIncomeCents) / 100;
            const bCost = (b.costsCents + b.feesCents) / 100;
            const bNet = b.netCents / 100;
            const rows: [string, number, number, number, string][] = [
              ['Reselling', active.current.revenue, active.current.revenue - active.current.profit, active.current.profit, `${active.current.orderCount} orders`],
              ['Bloom Ledger', bRev, bCost, bNet, [
                b.months ? `${b.months} monthly invoice${b.months === 1 ? '' : 's'}` : '',
                b.toDate ? (bloomState === 'stale' || asOf ? `month to date, as of ${asOf ?? 'an earlier read'}${bloomState === 'stale' ? '' : ' (refreshing)'}` : 'month to date (live, not final)') : '',
              ].filter(Boolean).join(' + ') || (bloomDown ? 'Bloom Ledger not reachable' : bloomState === 'none' ? 'no earnings' : 'nothing from Bloom in this period')],
            ];
            return (
              <div className="rounded-lg border border-gray-800 overflow-hidden">
                <div className="px-4 py-2 bg-gray-900 flex items-baseline justify-between gap-2">
                  <p className="text-gray-300 text-sm font-medium">All side hustles</p>
                  <Link href="/books/darkbloom" className="text-xs text-blue-400 hover:underline">Darkbloom invoices</Link>
                </div>
                <table className="w-full text-sm">
                  <thead className="text-gray-400 text-xs uppercase">
                    <tr>
                      <th className="px-4 py-2 text-left">Source</th>
                      <th className="px-4 py-2 text-right">Revenue</th>
                      <th className="px-4 py-2 text-right">Cost</th>
                      <th className="px-4 py-2 text-right">Profit</th>
                      <th className="hidden sm:table-cell px-4 py-2 text-left">Basis</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800">
                    {rows.map(([name, rev, cost, profit, basis]) => (
                      <tr key={name}>
                        <td className="px-4 py-2 text-gray-300">{name}</td>
                        {name === 'Bloom Ledger' && bloomLoading ? (
                          <td colSpan={3} className="px-4 py-2 text-right text-gray-500">reading Bloom Ledger…</td>
                        ) : name === 'Bloom Ledger' && bloomFetchFailed ? (
                          <td colSpan={3} className="px-4 py-2 text-right text-amber-400">Bloom Ledger figures could not be loaded <button onClick={() => { setBloomFailed(false); loadBloom(); }} className="ml-2 text-blue-400 hover:underline">Retry</button></td>
                        ) : name === 'Bloom Ledger' && bloomDown ? (
                          <td colSpan={3} className="px-4 py-2 text-right text-gray-500">— not reachable</td>
                        ) : (<>
                          <td className="px-4 py-2 text-right text-gray-300">{fmtExact(rev)}</td>
                          <td className="px-4 py-2 text-right text-gray-300">{fmtExact(cost)}</td>
                          <td className={`px-4 py-2 text-right font-medium ${profit >= 0 ? 'text-green-400' : 'text-red-400'}`}>{fmtExact(profit)}</td>
                        </>)}
                        <td className="hidden sm:table-cell px-4 py-2 text-gray-500 text-xs">{basis}</td>
                      </tr>
                    ))}
                    <tr className="bg-gray-900/60">
                      <td className="px-4 py-2 font-medium text-white">Combined</td>
                      {bloomLoading ? <td colSpan={3} className="px-4 py-2 text-right text-gray-500">reading Bloom Ledger…</td> : bloomFetchFailed ? <td colSpan={3} className="px-4 py-2 text-right text-gray-500">— needs the Bloom Ledger figures</td> : (<>
                      <td className="px-4 py-2 text-right text-gray-300">{fmtExact(active.current.revenue + bRev)}</td>
                      <td className="px-4 py-2 text-right text-gray-300">{fmtExact(rows[0][2] + bCost)}</td>
                      <td className={`px-4 py-2 text-right font-semibold ${active.current.profit + bNet >= 0 ? 'text-green-400' : 'text-red-400'}`}>{fmtExact(active.current.profit + bNet)}</td>
                      </>)}
                      <td className="hidden sm:table-cell px-4 py-2 text-gray-500 text-xs"></td>
                    </tr>
                  </tbody>
                </table>
                {bloomNote && <p className={`px-4 pt-2 text-xs ${bloomState === 'none' ? 'text-gray-500' : 'text-amber-400'}`}>{bloomNote}</p>}
                <p className="px-4 py-2 text-xs text-gray-500">Bloom counts whole months once invoiced (on the 1st of the next month), and a month not yet invoiced to date from Bloom Ledger's live figures, which change until the invoice is final. Bloom cost is Darkbloom's fee, metered power, depreciation, any lease and any purchases as Bloom Ledger computes them; reselling cost here is revenue minus profit (order costs plus loan interest, less cashback).</p>
              </div>
            );
          })()}

          {/* Comparison table */}
          <div className="rounded-lg border border-gray-800 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
                <tr>
                  <th className="px-4 py-2 text-left">Metric</th>
                  <th className="px-4 py-2 text-right">{PERIOD_LABELS[activePeriod]}</th>
                  <th className="hidden sm:table-cell px-4 py-2 text-right">Same Period Last Year</th>
                  <th className="px-4 py-2 text-right">Change</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-800">
                {([
                  ['Profit',      active.current.profit,      active.comparison.profit,      'currency', false],
                  ['Revenue',     active.current.revenue,     active.comparison.revenue,     'currency', false],
                  ['Cost',        active.current.cost,        active.comparison.cost,        'currency', true],
                  ['Cashback',    active.current.cashback,    active.comparison.cashback,    'currency', false],
                  ...((active.current.costcoCash || active.comparison.costcoCash)
                    ? [['Costco Cash (not in profit)', active.current.costcoCash, active.comparison.costcoCash, 'currency', false] as RowFormat]
                    : []),
                  ...((active.current.loanInterest || active.comparison.loanInterest)
                    ? [['Loan interest & fees', active.current.loanInterest, active.comparison.loanInterest, 'currency', true] as RowFormat]
                    : []),
                  ['Orders',      active.current.orderCount,  active.comparison.orderCount,  'int',      false],
                  // Each program gets its points row and, directly under it, what
                  // those points cost. centsPerPoint returns null when a program
                  // somehow has cost but no points; NaN carries that through to a
                  // dash rather than an Infinity on screen.
                  ...(Object.keys({ ...active.current.milesByProgram, ...active.comparison.milesByProgram }).length > 0
                    ? Object.keys({ ...active.current.milesByProgram, ...active.comparison.milesByProgram }).flatMap(prog => ([
                        [
                          prog, active.current.milesByProgram[prog] ?? 0, active.comparison.milesByProgram[prog] ?? 0, 'int', false,
                        ],
                        [
                          `${prog} — cost/pt`,
                          centsPerPoint(active.current.pointCostByProgram[prog] ?? 0, active.current.milesByProgram[prog] ?? 0) ?? NaN,
                          centsPerPoint(active.comparison.pointCostByProgram[prog] ?? 0, active.comparison.milesByProgram[prog] ?? 0) ?? NaN,
                          'cpp', true,
                        ],
                      ] as RowFormat[]))
                    : active.current.miles > 0
                    ? [
                        ['Miles / Pts', active.current.miles, active.comparison.miles, 'int', false] as RowFormat,
                        ['Cost / pt', centsPerPoint(active.current.pointCost, active.current.miles) ?? NaN,
                          centsPerPoint(active.comparison.pointCost, active.comparison.miles) ?? NaN, 'cpp', true] as RowFormat,
                      ]
                    : []),
                ] as RowFormat[]).map(([label, cur, prior, fmt2, isNegGood]) => {
                  const diff = cur - prior;
                  const p = pct(cur, prior);
                  const positive = isNegGood ? diff <= 0 : diff >= 0;
                  const comparable = Number.isFinite(cur) && Number.isFinite(prior) && prior !== 0;
                  const display = (n: number) =>
                    fmt2 === 'cpp' ? fmtCpp(Number.isFinite(n) ? n : null)
                    : fmt2 === 'int' ? n.toLocaleString()
                    : fmtExact(n);
                  return (
                    <tr key={label} className="hover:bg-gray-900/40">
                      <td className="px-4 py-2.5 font-medium text-gray-300">{label}</td>
                      <td className="px-4 py-2.5 text-right text-white">{display(cur)}</td>
                      <td className="hidden sm:table-cell px-4 py-2.5 text-right text-gray-400">{display(prior)}</td>
                      <td className="px-4 py-2.5 text-right">
                        {!comparable ? (
                          <span className="text-gray-600 text-xs">—</span>
                        ) : (
                          <span className={`text-xs font-medium ${positive ? 'text-green-400' : 'text-red-400'}`}>
                            {diff >= 0 ? '+' : ''}{display(diff)}
                            {p !== null && ` (${p >= 0 ? '+' : ''}${p.toFixed(1)}%)`}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* Period monthly breakdown — shown for multi-month periods */}
      {active && MULTI_MONTH_PERIODS.has(activePeriod) && monthly && (() => {
        const start = active.range.start.slice(0, 7);
        const end = active.range.end.slice(0, 7);
        const periodMonths = monthly.filter(m => m.month >= start && m.month <= end);
        return periodMonths.length >= 2 ? (
          <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-4">
            <MonthBreakdown months={periodMonths} label={PERIOD_LABELS[activePeriod]} />
          </div>
        ) : null;
      })()}

      {/* Monthly table: Interest column so each month's profit matches the home page */}
      {monthly && monthly.length > 0 && !!bloomInvoiceCount && bloomFetchFailed && (
        <p className="text-xs text-amber-400">Bloom Ledger figures could not be loaded, so the Bloom and Combined columns are left blank. <button onClick={() => { setBloomFailed(false); loadBloom(); }} className="ml-1 text-blue-400 hover:underline">Retry</button></p>
      )}
      {monthly && monthly.length > 0 && (
        <div className="rounded-lg border border-gray-800 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
              <tr>
                <th className="px-4 py-2 text-left">Month</th>
                <th className="px-4 py-2 text-right">Revenue</th>
                <th className="px-4 py-2 text-right">Cost</th>
                <th className="px-4 py-2 text-right">Cashback</th>
                <th className="px-4 py-2 text-right">Loan interest &amp; fees</th>
                <th className="px-4 py-2 text-right">Profit</th>
                {!!bloomInvoiceCount && <th className="px-4 py-2 text-right">Bloom</th>}
                {!!bloomInvoiceCount && <th className="px-4 py-2 text-right">Combined</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {[...monthly.slice(-13)].reverse().map(m => (
                <tr key={m.month} className="hover:bg-gray-900/40">
                  <td className="px-4 py-2 text-gray-300">{m.month}</td>
                  <td className="px-4 py-2 text-right text-gray-300">{fmtExact(m.revenue)}</td>
                  <td className="px-4 py-2 text-right text-gray-300">{fmtExact(m.cost)}</td>
                  <td className="px-4 py-2 text-right text-gray-300">{fmtExact(m.cashback)}</td>
                  <td className="px-4 py-2 text-right text-gray-400">{m.interest ? fmtExact(m.interest) : '—'}</td>
                  <td className={`px-4 py-2 text-right font-medium ${m.profit >= 0 ? 'text-green-400' : 'text-red-400'}`}>{fmtExact(m.profit)}</td>
                  {!!bloomInvoiceCount && <td className="px-4 py-2 text-right text-gray-300">{bloomLoading ? '…' : bloomFetchFailed ? '—' : m.bloomNet ? fmtExact(m.bloomNet) : '—'}{m.bloomToDate && <span className="block text-[10px] text-gray-500">to date</span>}</td>}
                  {!!bloomInvoiceCount && <td className="px-4 py-2 text-right font-medium text-white">{bloomLoading ? '…' : bloomFetchFailed ? '—' : fmtExact(m.combined ?? m.profit)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Monthly profit chart — always visible */}
      {monthly && monthly.length > 0 && (
        <div className="rounded-lg border border-gray-800 bg-gray-900/40 p-4">
          <MonthChart months={monthly.slice(-13)} />
        </div>
      )}
    </div>
  );
}
