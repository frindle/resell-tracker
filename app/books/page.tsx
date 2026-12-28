'use client';

import { useCallback, useEffect, useState } from 'react';
import { formatReconcileSummary, type ReconcileSummaryInput } from '@/lib/books/reconcileSummary';
import { laDay } from '@/lib/books/dates';
import { MonthColumns, SERIES } from '@/components/charts';
import { BooksShell, Off, Table, api, money } from './ui';

type Status = { enabled: boolean; goLive: string; tallyConfigured: boolean };
type Trial = { rows: { accountId: number; code: string; name: string; type: string; balanceCents: number }[]; totalCents: number };
type Pnl = { month: string; business: string; incomeCents: number; cogsCents: number; expenseCents: number; netCents: number }[];
type Entry = { id: number; date: string; memo: string; source: string; reversedAt: string | null; lines: { id: number; amountCents: number; account: { code: string; name: string } }[] };
type Tally = { configured: boolean; months: { month: string; postedEntryId: number | null; withdrawableCents: number | null; notComputed: { machine: string | null; column: string }[] }[] };

export default function BooksPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [trial, setTrial] = useState<Trial | null>(null);
  const [pnl, setPnl] = useState<Pnl>([]);
  const [journal, setJournal] = useState<Entry[]>([]);
  const [tally, setTally] = useState<Tally | null>(null);
  const [msg, setMsg] = useState('');
  const [goLive, setGoLive] = useState('');
  const [asOf, setAsOf] = useState('');
  const [fAccount, setFAccount] = useState('');
  const [fOrder, setFOrder] = useState('');
  const [fSource, setFSource] = useState('');

  const load = useCallback(async () => {
    const s = await api<Status>('/api/books/status');
    setStatus(s.data);
    setGoLive(s.data.goLive ?? '');
    if (!s.data.enabled) return;
    const [r, j, t] = await Promise.all([api<{ trial: Trial; pnl: Pnl }>(`/api/books/report${asOf ? `?to=${asOf}` : ''}`), api<Entry[]>(`/api/books/journal?${new URLSearchParams({ limit: '50', ...(fAccount ? { account: fAccount } : {}), ...(fOrder ? { orderId: fOrder } : {}), ...(fSource ? { source: fSource } : {}) })}`), api<Tally>('/api/books/tally')]);
    if (r.ok) { setTrial(r.data.trial); setPnl(r.data.pnl); }
    if (j.ok) setJournal(j.data as unknown as Entry[]);
    if (t.ok) setTally(t.data);
  }, [asOf, fAccount, fOrder, fSource]);
  useEffect(() => { load(); }, [load]);

  async function act(url: string, label: string) {
    setMsg(`${label}...`);
    const r = await api<Record<string, unknown>>(url, 'POST');
    const t = r.data as { posted?: number; reversed?: number; errors?: string[] };
    setMsg(r.ok ? (url.endsWith('/reconcile') ? formatReconcileSummary(r.data as ReconcileSummaryInput, status?.goLive, laDay(new Date())) : `${label} done: ${t.posted ?? 0} posted, ${t.reversed ?? 0} reversed.${t.errors?.length ? ` ${t.errors.length} errors: ${t.errors.join('; ')}` : ''}`) : `${label} failed: ${r.data.error}`);
    load();
  }
  async function toggle(enabled: boolean) {
    const r = await api('/api/books/status', 'POST', enabled ? { enabled, goLive } : { enabled });
    setMsg(r.ok ? '' : r.data.error ?? 'Could not change books. Try again.');
    load();
  }

  const thisMonth = laDay(new Date()).slice(0, 7);
  const months = [...new Set(pnl.map(p => p.month))].sort().slice(-12);
  const businesses = [...new Set(pnl.map(p => p.business))].sort().slice(0, 3);
  const shown = asOf ? months[months.length - 1] ?? thisMonth : thisMonth;
  const name = (b: string) => b.charAt(0).toUpperCase() + b.slice(1);
  const color = (b: string) => (b === 'resell' ? SERIES.resell : b === 'darkbloom' ? SERIES.second : '#9ca3af');
  const nowNet = (b: string) => pnl.filter(p => p.month === shown && p.business === b).reduce((t, p) => t + p.netCents, 0);
  const headline = businesses.length === 0 ? 'No activity in the books yet.' : `${asOf ? `Net in ${shown}` : 'Net this month'}: ${businesses.map(b => `${name(b)} ${money(nowNet(b))}`).join(', ')}.`;
  if (!status) return <BooksShell title="Books"><div className="text-gray-500 text-sm">Loading...</div></BooksShell>;
  return (
    <BooksShell title="Books">
      {!status.enabled && (
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="text-xs text-gray-400 space-y-1"><span>Go-live date</span>
            <input className="input" value={goLive} onChange={e => setGoLive(e.target.value)} placeholder="YYYY-MM-DD" /></label>
          <button className="min-h-11 bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => toggle(!status.enabled)}>Turn books on</button>
        </div>
      )}
      {!status.enabled && msg && <div className="text-xs text-gray-400 break-all">{msg}</div>}
      {!status.enabled ? <Off /> : (
        <>
          <section className="space-y-3">
            <p className="text-2xl font-semibold text-white">{headline}</p>
            <MonthColumns title="Net profit by month" format={money} selectedKey={shown} series={businesses.map(b => ({ name: name(b), color: color(b) }))}
              months={months.map(m => ({ key: m, label: m, values: businesses.map(b => pnl.filter(p => p.month === m && p.business === b).reduce<number | null>((t, p) => (t ?? 0) + p.netCents, null)) }))} />
          </section>
          <section className="space-y-2">
            <h2 className="text-base font-medium text-gray-100">Profit and loss by month</h2>
            <Table head={['Month', 'Business', 'Income', 'COGS', 'Expenses', 'Net']} rows={pnl.map(p => [p.month, p.business, money(p.incomeCents), money(p.cogsCents), money(p.expenseCents), money(p.netCents)])} />
          </section>
          <section className="space-y-2">
            <div className="flex flex-wrap items-end gap-3">
              <label className="text-xs text-gray-400 space-y-1"><span>Trial balance as of</span>
                <input type="date" className="input" value={asOf} onChange={e => setAsOf(e.target.value)} /></label>
              {asOf && <button className="text-xs text-gray-400 underline" onClick={() => setAsOf('')}>today</button>}
            </div>
            <h2 className="text-base font-medium text-gray-100">Trial balance {trial && trial.totalCents !== 0 && <span className="text-red-400">(does not sum to zero: {money(trial.totalCents)})</span>}</h2>
            <Table head={['Code', 'Account', 'Type', 'Balance (debit +, credit -)']} rows={(trial?.rows ?? []).map(r => [r.code, r.name, r.type, money(r.balanceCents)])} />
          </section>
          {tally && (() => {
            const booksBal = (trial?.rows ?? []).filter(r => r.code === '1500').reduce((t, r) => t + r.balanceCents, 0);
            const last = [...tally.months].reverse().find(m => m.withdrawableCents != null);
            const diff = last?.withdrawableCents != null ? booksBal - last.withdrawableCents : null;
            return (
              <section className="space-y-2">
                <h2 className="text-base font-medium text-gray-100">Darkbloom tally {tally.configured ? '' : '(BLOOM_LEDGER_URL not set, disabled)'}</h2>
                <div className="grid grid-cols-3 gap-3 text-sm">
                  <div className="border border-gray-700 rounded-md p-2"><div className="text-xs text-gray-400">Books Darkbloom balance</div>{money(booksBal)}</div>
                  <div className="border border-gray-700 rounded-md p-2"><div className="text-xs text-gray-400">Tally withdrawable{last ? ` (${last.month})` : ''}</div>{last ? money(last.withdrawableCents) : 'not computed'}</div>
                  <div className={`rounded-md p-2 border ${diff != null && diff !== 0 ? 'border-red-500 bg-red-950/40 text-red-300' : 'border-gray-700'}`}><div className="text-xs text-gray-400">Difference</div>{diff == null ? 'not computed' : money(diff)}</div>
                </div>
                <Table head={['Month', 'Posted entry', 'Tally withdrawable balance', 'Not computed']} rows={tally.months.map(m => [
                  m.month, m.postedEntryId ? `#${m.postedEntryId}` : '-', m.withdrawableCents == null ? 'not computed' : money(m.withdrawableCents),
                  m.notComputed?.length ? m.notComputed.map(c => `${c.machine ?? 'shared'}: ${c.column.replace(/_cents$/, '')}`).join(', ') : '-',
                ])} />
              </section>
            );
          })()}
          <section className="space-y-2">
            <h2 className="text-base font-medium text-gray-100">Recent journal entries</h2>
            <div className="flex flex-wrap gap-3 text-xs text-gray-400">
              <label className="space-y-1"><span>Account code</span><input className="input" value={fAccount} onChange={e => setFAccount(e.target.value)} placeholder="e.g. 1400" /></label>
              <label className="space-y-1"><span>Order id</span><input className="input" value={fOrder} onChange={e => setFOrder(e.target.value)} placeholder="e.g. 123" /></label>
              <label className="space-y-1"><span>Source</span>
                <select className="input" value={fSource} onChange={e => setFSource(e.target.value)}>
                  <option value="">all</option>{['order', 'opening', 'cost', 'darkbloom', 'reversal'].map(x => <option key={x} value={x}>{x}</option>)}
                </select></label>
            </div>
            <Table head={['#', 'Date', 'Source', 'Memo', 'Lines']} rows={journal.map(e => [
              e.id, e.date, e.source, <span key="m" className={e.reversedAt ? 'line-through text-gray-500' : ''}>{e.memo}</span>,
              <div key="l" className="text-xs text-gray-400 space-y-0.5">{e.lines.map(l => <div key={l.id}>{l.account.code} {l.account.name}: {money(l.amountCents)}</div>)}</div>,
            ])} />
          </section>
          {msg && <div className="text-xs text-gray-400 break-all">{msg}</div>}
          <details className="border-t border-gray-800 pt-3 text-sm">
            <summary className="flex min-h-11 w-fit cursor-pointer items-center text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400">Books settings</summary>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <label className="text-xs text-gray-400 space-y-1"><span>Go-live date</span>
                <input className="input" value={goLive} disabled={status.enabled} title="Turn books off to change the go-live date" onChange={e => setGoLive(e.target.value)} placeholder="YYYY-MM-DD" /></label>
              <button className="min-h-11 border border-gray-600 text-gray-200 px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => act('/api/books/reconcile', 'Reconcile')}>Reconcile now</button>
              {status.tallyConfigured && <button className="min-h-11 border border-gray-600 text-gray-200 px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => act('/api/books/tally', 'Darkbloom tally sync')}>Sync Darkbloom tally</button>}
              <button className="min-h-11 border border-red-800 text-red-300 px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => toggle(!status.enabled)}>Turn books off</button>
            </div>
          </details>
        </>
      )}
    </BooksShell>
  );
}
