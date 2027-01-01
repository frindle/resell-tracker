'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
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
  const router = useRouter();
  const [status, setStatus] = useState<Status | null>(null);
  const [trial, setTrial] = useState<Trial | null>(null);
  const [pnl, setPnl] = useState<Pnl>([]);
  const [journal, setJournal] = useState<Entry[]>([]);
  const [tally, setTally] = useState<Tally | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [goLive, setGoLive] = useState('');
  const [asOf, setAsOf] = useState('');
  const [fAccount, setFAccount] = useState('');
  const [fOrder, setFOrder] = useState('');
  const [fSource, setFSource] = useState('');
  const say = (text: string, bad = false) => setMsg({ text, bad });

  useEffect(() => {
    let live = true;
    (async () => {
      const s = await api<Status>('/api/books/status');
      if (!live) return;
      if (!s.ok) { setErr(s.data.error ?? 'Could not load the books.'); return; }
      setErr('');
      setStatus(s.data);
      setGoLive(s.data.goLive ?? '');
      if (!s.data.enabled) return;
      const [r, j, t] = await Promise.all([api<{ trial: Trial; pnl: Pnl }>(`/api/books/report${asOf ? `?to=${asOf}` : ''}`), api<Entry[]>(`/api/books/journal?${new URLSearchParams({ limit: '50', ...(fAccount ? { account: fAccount } : {}), ...(fOrder ? { orderId: fOrder } : {}), ...(fSource ? { source: fSource } : {}) })}`), api<Tally>('/api/books/tally')]);
      if (!live) return;
      if (r.ok) { setTrial(r.data.trial); setPnl(r.data.pnl); }
      if (j.ok) setJournal(j.data as unknown as Entry[]);
      if (t.ok) setTally(t.data);
      if (!r.ok || !j.ok || !t.ok) setErr('Some figures could not load, so they may be out of date. Reload the page to try again.');
    })();
    return () => { live = false; };
  }, [asOf, fAccount, fOrder, fSource, tick]);

  async function act(url: string, label: string) {
    say(`${label}...`);
    const r = await api<Record<string, unknown>>(url, 'POST');
    const t = r.data as { posted?: number; reversed?: number; errors?: string[] };
    if ('disabled' in r.data) say(`${label} is switched off on this server.`);
    else if (r.ok) say(url.endsWith('/reconcile') ? formatReconcileSummary(r.data as ReconcileSummaryInput, status?.goLive, laDay(new Date())) : `${label} done: ${t.posted ?? 0} posted, ${t.reversed ?? 0} reversed.${t.errors?.length ? ` ${t.errors.length} errors: ${t.errors.join('; ')}` : ''}`);
    else say(`${label} failed: ${(r.data.error ?? 'unknown error').replace(/\.$/, '')}. Try again.`, true);
    setTick(n => n + 1);
  }
  async function toggle(enabled: boolean) {
    const r = await api('/api/books/status', 'POST', enabled ? { enabled, goLive } : { enabled });
    if (r.ok) { setMsg(null); router.refresh(); } else say(r.data.error ?? 'Could not change books. Try again.', true);
    setTick(n => n + 1);
  }

  const thisMonth = laDay(new Date()).slice(0, 7);
  const months = [...new Set(pnl.map(p => p.month))].sort().slice(-12);
  const businesses = [...new Set(pnl.map(p => p.business))].sort().slice(0, 3);
  const shown = asOf ? months[months.length - 1] ?? thisMonth : thisMonth;
  const fm = (m: string, o: Intl.DateTimeFormatOptions) => new Date(`${m}-01T00:00:00Z`).toLocaleString('en-US', { ...o, timeZone: 'UTC' });
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.slice(0, 4) === thisMonth.slice(0, 4) ? {} : { year: 'numeric' }), timeZone: 'UTC' });
  const name = (b: string) => b.charAt(0).toUpperCase() + b.slice(1);
  const color = (b: string) => (b === 'resell' ? SERIES.resell : b === 'darkbloom' ? SERIES.second : '#9ca3af');
  const nowNet = (b: string) => pnl.filter(p => p.month === shown && p.business === b).reduce((t, p) => t + p.netCents, 0);
  const headline = businesses.length === 0 ? 'No activity in the books yet.' : `${asOf ? `Net in ${fm(shown, { month: 'long', year: 'numeric' })}` : 'Net this month'}: ${businesses.map(b => `${name(b)} ${money(nowNet(b))}`).join(', ')}.`;
  const booksBal = (trial?.rows ?? []).filter(r => r.code === '1500').reduce((t, r) => t + r.balanceCents, 0);
  const last = tally ? [...tally.months].reverse().find(m => m.withdrawableCents != null) : undefined;
  const diff = last?.withdrawableCents != null ? booksBal - last.withdrawableCents : null;
  const sum = 'w-fit cursor-pointer py-3 text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400';
  const fold = 'border-t border-gray-800 pt-3 text-sm';
  const btn = 'min-h-11 border px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400';
  const note = msg && <div role={msg.bad ? 'alert' : 'status'} className={`text-xs break-words ${msg.bad ? 'text-red-400' : 'text-gray-400'}`}>{msg.text}</div>;
  if (!status) return <BooksShell title="Books">{err ? <p role="alert" className="text-sm text-red-400">{err}</p> : <div className="text-gray-400 text-sm">Loading...</div>}</BooksShell>;
  return (
    <BooksShell title="Books">
      {!status.enabled && (
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="text-xs text-gray-400 space-y-1"><span>Go-live date</span>
            <input className="input" value={goLive} onChange={e => setGoLive(e.target.value)} placeholder="YYYY-MM-DD" /></label>
          <button className="min-h-11 bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => toggle(!status.enabled)}>Turn books on</button>
        </div>
      )}
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      {!status.enabled && note}
      {!status.enabled ? <Off /> : (
        <>
          <section className="space-y-3">
            <p className="text-2xl font-semibold text-white">{headline}</p>
            <MonthColumns title="Net profit by month" format={money} selectedKey={shown} series={businesses.map(b => ({ name: name(b), color: color(b) }))}
              months={months.map(m => ({ key: m, label: fm(m, { month: 'short' }), values: businesses.map(b => pnl.filter(p => p.month === m && p.business === b).reduce<number | null>((t, p) => (t ?? 0) + p.netCents, null)) }))} />
          </section>
          <section className="space-y-2">
            <h2 className="text-base font-medium text-gray-100">Profit and loss by month</h2>
            <Table head={['Month', 'Business', 'Net', 'Income', 'COGS', 'Expenses']} rows={[...pnl].sort((x, y) => y.month.localeCompare(x.month) || x.business.localeCompare(y.business)).map(p => [fm(p.month, { month: 'short', year: 'numeric' }), name(p.business), money(p.netCents), money(p.incomeCents), money(p.cogsCents), money(p.expenseCents)])} />
          </section>
          <details className={fold}>
            <summary className={sum}>Trial balance{trial && trial.totalCents !== 0 && <span className="ml-1 text-red-400">(does not sum to zero: {money(trial.totalCents)})</span>}</summary>
            <div className="mt-2 space-y-2">
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-xs text-gray-400 space-y-1"><span>Trial balance as of</span>
                  <input type="date" className="input" value={asOf} onChange={e => setAsOf(e.target.value)} /></label>
                {asOf && <button className="min-h-11 px-2 text-xs text-gray-400 underline focus-visible:outline-2 focus-visible:outline-blue-400" onClick={() => setAsOf('')}>Back to today</button>}
              </div>
              <Table head={['Code', 'Account', 'Type', 'Balance (debit +, credit -)']} rows={(trial?.rows ?? []).map(r => [r.code, r.name, r.type, money(r.balanceCents)])} />
            </div>
          </details>
          {tally && (
            <details className={fold}>
              <summary className={sum}>Darkbloom tally{!tally.configured ? <span className="ml-1 text-gray-400">(Not connected on this server)</span> : diff != null && diff !== 0 && <span className="ml-1 text-red-400">(books differ from the tally by {money(diff)})</span>}</summary>
              <div className="mt-2 space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
                  <div className="border border-gray-700 rounded-md p-2"><div className="text-xs text-gray-400">Books Darkbloom balance</div><span className="whitespace-nowrap">{money(booksBal)}</span></div>
                  <div className="border border-gray-700 rounded-md p-2"><div className="text-xs text-gray-400">Tally withdrawable{last ? ` (${fm(last.month, { month: 'short', year: 'numeric' })})` : ''}</div><span className="whitespace-nowrap">{last ? money(last.withdrawableCents) : 'not computed'}</span></div>
                  <div className={`rounded-md p-2 border ${diff != null && diff !== 0 ? 'border-red-500 bg-red-950/40 text-red-300' : 'border-gray-700'}`}><div className="text-xs text-gray-400">Difference</div><span className="whitespace-nowrap">{diff == null ? 'not computed' : money(diff)}</span></div>
                </div>
                <Table head={['Month', 'Posted entry', 'Tally withdrawable balance', 'Not computed']} rows={tally.months.map(m => [
                  fm(m.month, { month: 'short', year: 'numeric' }), m.postedEntryId ? `#${m.postedEntryId}` : '-', m.withdrawableCents == null ? 'not computed' : money(m.withdrawableCents),
                  m.notComputed?.length ? m.notComputed.map(c => `${c.machine ?? 'shared'}: ${c.column.replace(/_cents$/, '')}`).join(', ') : '-',
                ])} />
              </div>
            </details>
          )}
          <details className={fold}>
            <summary className={sum}>Journal entries</summary>
            <div className="mt-2 space-y-2">
              <div className="flex flex-wrap gap-3 text-xs text-gray-400">
                <label className="space-y-1"><span>Account code</span><input className="input" value={fAccount} onChange={e => setFAccount(e.target.value)} placeholder="e.g. 1400" /></label>
                <label className="space-y-1"><span>Order id</span><input className="input" value={fOrder} onChange={e => setFOrder(e.target.value)} placeholder="e.g. 123" /></label>
                <label className="space-y-1"><span>Source</span>
                  <select className="input" value={fSource} onChange={e => setFSource(e.target.value)}>
                    <option value="">all</option>{['order', 'opening', 'cost', 'darkbloom', 'reversal'].map(x => <option key={x} value={x}>{x}</option>)}
                  </select></label>
              </div>
              <Table head={['#', 'Date', 'Source', 'Memo', 'Lines']} rows={journal.map(e => [
                e.id, day(e.date), e.source, <span key="m" className={e.reversedAt ? 'line-through text-gray-500' : ''}>{e.memo}</span>,
                <div key="l" className="text-xs text-gray-400 space-y-0.5">{e.lines.map(l => <div key={l.id}>{l.account.code} {l.account.name}: <span className="whitespace-nowrap">{money(l.amountCents)}</span></div>)}</div>,
              ])} />
            </div>
          </details>
          <details className={fold}>
            <summary className={sum}>Books settings{msg?.bad && <span className="ml-1 text-red-400">(last action failed)</span>}</summary>
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <label className="text-xs text-gray-400 space-y-1"><span>Go-live date</span>
                <input className="input" value={goLive} disabled={status.enabled} title="Turn books off to change the go-live date" onChange={e => setGoLive(e.target.value)} placeholder="YYYY-MM-DD" /></label>
              <button className={`${btn} border-gray-600 text-gray-200`} onClick={() => act('/api/books/reconcile', 'Reconcile')}>Reconcile now</button>
              {status.tallyConfigured && <button className={`${btn} border-gray-600 text-gray-200`} onClick={() => act('/api/books/tally', 'Darkbloom tally sync')}>Sync Darkbloom tally</button>}
              <button className={`${btn} border-red-800 text-red-300`} onClick={() => toggle(!status.enabled)}>Turn books off</button>
            </div>
            {msg && <div className="mt-2">{note}</div>}
          </details>
        </>
      )}
    </BooksShell>
  );
}
