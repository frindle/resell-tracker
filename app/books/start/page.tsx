'use client';

import { useCallback, useEffect, useState } from 'react';
import type { startCheck } from '@/lib/books/start/service';
import type { TieOut } from '@/lib/books/start/tieout';
import { BooksShell, Table, api, money } from '../ui';

type Check = Awaited<ReturnType<typeof startCheck>>;
type Source = Check['sources'][number];
type Data = { check: Check; tieOut: TieOut | null };

const btn = 'bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-3 py-1.5 rounded-md';
const btn2 = 'border border-gray-600 hover:border-gray-400 disabled:opacity-50 text-gray-200 text-sm px-3 py-1.5 rounded-md';
const KIND: Record<string, string> = { cost: 'Cost', bank: 'Bank account', card: 'Card', loan: 'Loan', commission: 'Commission', balance: 'Typed balance' };
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Dollars typed by a person to cents; null when it is not a number. */
const toCents = (v: string) => { const n = Number(v.replace(/[$,\s]/g, '')); return v.trim() && Number.isFinite(n) ? Math.round(n * 100) : null; };

function Leftovers({ c }: { c: Check }) {
  const s = c.stamps;
  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-gray-100">1. Ready to start for real?</h2>
      <p className={`text-sm ${c.ready ? 'text-green-400' : 'text-amber-300'}`}>{c.ready ? 'Nothing from a trial is in the way.' : `Not yet: ${count(c.problems.length, 'thing')} to clear.`}</p>
      {!c.ready && <ul className="list-disc pl-5 text-sm text-gray-200 space-y-1">{c.problems.map(p => <li key={p}>{p}</li>)}</ul>}
      {c.notes.length > 0 && <ul className="list-disc pl-5 text-xs text-gray-400 space-y-1">{c.notes.map(p => <li key={p}>{p}</li>)}</ul>}
      {c.opening.map(e => (
        <details key={e.id}><summary className="cursor-pointer text-sm text-gray-300">Opening entry #{e.id}, {e.date}: {count(e.lines.length, 'line')}</summary>
          <div className="mt-2"><Table head={['Account', 'Amount']} rows={e.lines.slice(0, 200).map(l => [l.account, money(l.cents)])} /></div></details>
      ))}
      {c.earlyCount > 0 && (
        <details><summary className="cursor-pointer text-sm text-gray-300">{count(c.earlyCount, 'live entry', 'live entries')} dated before {c.realGoLive}{c.costsPostedEarly.length ? `, ${c.costsPostedEarly.length} of them costs` : ''}</summary>
          <div className="mt-2"><Table head={['Entry', 'Date', 'What', 'From', 'Amount']} rows={c.early.map(e => [`#${e.id}`, e.date, e.memo, e.source, money(e.lines.reduce((n, l) => n + Math.max(0, l.cents), 0))])} /></div></details>
      )}
      {s.risky > 0 && (
        <details><summary className="cursor-pointer text-sm text-gray-300">{count(s.risky, 'order event date')} not backed by a real date</summary>
          <div className="mt-2"><Table head={['Order', 'Event', 'Stored date', 'Why']} rows={s.samples.map(x => [<a key="o" className="underline" href={`/orders/${x.orderId}`}>#{x.orderId}</a>, x.event.split(':')[0], x.date, x.kind === 'placeholder' ? 'Set to the go-live day, not the real day' : x.kind === 'not_now' ? 'No longer true for this order' : 'A guess'])} /></div></details>
      )}
    </section>
  );
}

function Marks({ rows, reload }: { rows: Source[]; reload: () => void }) {
  const [err, setErr] = useState('');
  const mark = async (r: Source, m: 'real' | 'made_up' | null) => {
    const res = await api('/api/books/start/marks', 'POST', { kind: r.kind, refId: r.id, mark: m });
    if (!res.ok) setErr(res.data.error ?? 'Not saved'); else { setErr(''); reload(); }
  };
  const left = rows.filter(r => !r.mark).length;
  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-gray-100">2. Which of these are real?</h2>
      <p className="text-sm text-gray-400 max-w-3xl">The app cannot tell a made-up row from a real one. Rows marked made up are left out of the year-end snapshot and the 2026 view. The row itself is not changed; delete or void it on its own page if you want it gone. {left > 0 ? `${left} not marked yet.` : 'All marked.'}</p>
      {err && <p className="text-sm text-red-400">{err}</p>}
      <div className="max-h-96 overflow-y-auto">
        <Table head={['Kind', 'Name', 'Detail', 'Date', 'Amount', 'Real?']} rows={rows.map(r => [KIND[r.kind], r.label, r.detail, r.date ?? '', r.cents == null ? '' : money(r.cents),
          <span key="m" className="inline-flex gap-1">{(['real', 'made_up'] as const).map(m => (
            <button key={m} aria-pressed={r.mark === m} onClick={() => mark(r, r.mark === m ? null : m)} className={`text-xs px-2 py-1 rounded border whitespace-nowrap ${r.mark === m ? (m === 'real' ? 'border-green-500 text-green-300' : 'border-amber-500 text-amber-300') : 'border-gray-700 text-gray-400'}`}>{m === 'real' ? 'Real' : 'Made up'}</button>
          ))}</span>])} />
      </div>
    </section>
  );
}

function Clean({ c, reload }: { c: Check; reload: () => void }) {
  const [backupId, setBackupId] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  async function backup() {
    setBusy(true);
    const r = await fetch('/api/books/start/backup', { method: 'POST' });
    if (r.ok) {
      const id = Number(r.headers.get('X-Backup-Id'));
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a');
      a.href = url; a.download = `books-backup-${id}.json`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setBackupId(id); setMsg(`Backup ${id} downloaded.`);
    } else setMsg('The backup failed; nothing was changed.');
    setBusy(false);
  }
  async function run() {
    setBusy(true); setMsg('Working...');
    const r = await api<{ reversed: number; corrections: number; stampsCleared: number; stampsKept: number }>('/api/books/start/clean', 'POST', { backupId, confirm: text });
    setBusy(false);
    setMsg(r.ok ? `Done. ${count(r.data.reversed, 'entry', 'entries')} reversed, ${r.data.stampsCleared} event dates cleared, ${r.data.stampsKept} kept. Every account is at zero on every day.` : `Nothing was changed: ${r.data.error}`);
    if (r.ok) { setText(''); setBackupId(null); reload(); }
  }
  const s = c.stamps;
  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold text-gray-100">3. Start clean</h2>
      {c.lastClean && <p className="text-sm text-gray-400">Last done {new Date(c.lastClean).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' })}.</p>}
      {c.confirmed ? <p className="text-sm text-gray-400">The opening balances are confirmed as real, so this is off.</p> : (
        <>
          <p className="text-sm text-gray-300">This is what changes, for you only:</p>
          <Table head={['Books record', 'What happens']} rows={[
            [count(c.liveCount, 'live entry', 'live entries'), c.liveCount ? 'Reversed on their own dates. Nothing is deleted from the journal; every account ends at zero on every day' : 'None'],
            ['Saved opening figures', c.openingInput ? 'Cleared, so the opening screen starts empty' : 'None saved'],
            [`${s.clear} of ${s.clear + s.real + s.observed} stored order event dates`, `Cleared: ${s.inferred} guessed, ${s.placeholder} set to the go-live day, ${s.amount} cashback amounts, ${s.notNow} no longer true. Kept: ${s.real} that match a date in the order, ${s.observed} the app saw on the day`],
            ['Locked months', c.locks.length ? `Unlocked: ${c.locks.join(', ')}` : 'None'],
            ['Darkbloom months', c.tally.length ? `Cleared: ${c.tally.join(', ')}. Months from go-live on post again` : 'None'],
            ['Go-live', c.goLive === c.realGoLive ? `Stays ${c.realGoLive}` : `${c.goLive} becomes ${c.realGoLive}`],
            ['Orders, bank rows, receipts, cards, costs, commissions', 'Not touched'],
          ]} />
          <div className="flex flex-wrap items-center gap-3">
            <button className={btn2} disabled={busy} onClick={backup}>Download backup</button>
            <input className="input w-44" value={text} onChange={e => setText(e.target.value)} placeholder={`Type ${c.confirmText}`} aria-label={`Type ${c.confirmText} to confirm`} />
            <button className="bg-red-700 hover:bg-red-600 disabled:opacity-40 text-white text-sm px-3 py-1.5 rounded-md" disabled={busy || backupId == null || text !== c.confirmText} onClick={run}>Start clean</button>
          </div>
          {backupId == null && <p className="text-xs text-gray-500">The button turns on after the backup is downloaded and the words are typed.</p>}
        </>
      )}
      {msg && <p className="text-sm text-gray-300" role="status">{msg}</p>}
    </section>
  );
}

function TieOutView({ t, c, onChange }: { t: TieOut; c: Check; onChange: (t: TieOut) => void }) {
  const [v, setV] = useState<Record<string, string>>(() => Object.fromEntries(t.rows.filter(r => r.realSource === 'typed here').map(r => [r.key, (r.realCents! / 100).toFixed(2)])));
  const counted0 = t.stock.some(s => s.counted != null) || t.rows.some(r => r.key === 'inventory' && r.realCents != null);
  const [counting, setCounting] = useState(counted0);
  const [found, setFound] = useState(() => new Set(t.stock.filter(s => s.counted).map(s => s.orderId)));
  const [extra, setExtra] = useState(() => t.extra.map(e => ({ label: e.label, v: (e.cents / 100).toFixed(2) })));
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState('');
  async function post(body: object, ok: string) {
    const r = await api<{ tieOut: TieOut }>('/api/books/start/tieout', 'POST', body);
    setMsg(r.ok ? ok : `Not saved: ${r.data.error}`);
    if (r.ok) onChange(r.data.tieOut);
  }
  function save() {
    const actual: Record<string, number> = {};
    for (const [k, x] of Object.entries(v)) { if (!x.trim()) continue; const n = toCents(x); if (n == null) { setMsg(`"${x}" is not an amount`); return; } actual[k] = n; }
    const more = extra.filter(e => e.label.trim() || e.v.trim()).map(e => ({ label: e.label, cents: toCents(e.v) }));
    if (more.some(e => e.cents == null)) { setMsg('Each extra item needs a name and an amount'); return; }
    void post({ action: 'save', actual, counted: counting ? [...found] : null, extra: counting ? more : [] }, 'Saved.');
  }
  const e = t.equity;
  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-400 max-w-3xl">Opening entry #{t.entryId} for {t.date}. Money owed on cards and loans is negative. A balance the bank feed or the year-end snapshot holds for that day is filled in; type the rest from the statement, and what each group owes from its own site.</p>
      <Table head={['Account', 'Opening', 'Real', 'Difference', 'Type the real figure']} rows={t.rows.map(r => [r.name, money(r.openingCents),
        r.realCents == null ? <span key="n" className="text-amber-300">not entered</span> : <span key="r">{money(r.realCents)} <span className="text-xs text-gray-500">{r.realSource}</span></span>,
        r.differenceCents == null ? '' : <span key="d" className={r.differenceCents ? 'text-red-400' : 'text-green-400'}>{r.differenceCents ? money(r.differenceCents) : 'matches'}</span>,
        r.key === 'inventory' ? <button key="c" className="underline text-blue-400 text-sm" onClick={() => setCounting(true)}>Count the list below</button>
          : <input key="i" className="input w-32 text-right" value={v[r.key] ?? ''} onChange={x => setV({ ...v, [r.key]: x.target.value })} placeholder="0.00" aria-label={`Real figure for ${r.name}`} />])} />

      {counting && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-gray-300">Tick what is really there ({found.size} of {t.stock.length})</h3>
          <div className="max-h-72 overflow-y-auto"><Table head={['Found', 'Order', 'Cost']} rows={t.stock.map(s => [
            <input key="c" type="checkbox" checked={found.has(s.orderId)} aria-label={`Found ${s.label}`} onChange={() => setFound(f => { const n = new Set(f); if (!n.delete(s.orderId)) n.add(s.orderId); return n; })} />,
            <a key="o" className="underline" href={`/orders/${s.orderId}`}>{s.label}</a>, money(s.cents)])} /></div>
          {extra.map((x, i) => <div key={i} className="flex gap-2">
            <input className="input w-64" value={x.label} placeholder="Something not on the list" aria-label="Extra item" onChange={q => setExtra(extra.map((y, j) => (j === i ? { ...y, label: q.target.value } : y)))} />
            <input className="input w-32 text-right" value={x.v} placeholder="Cost" aria-label="Extra item cost" onChange={q => setExtra(extra.map((y, j) => (j === i ? { ...y, v: q.target.value } : y)))} /></div>)}
          <button className="text-sm underline text-blue-400" onClick={() => setExtra([...extra, { label: '', v: '' }])}>Add something not on the list</button>
        </div>
      )}
      <button className={btn} onClick={save}>Save real figures</button>

      <div className="space-y-2">
        <h3 className="text-sm font-medium text-gray-300">What makes up Opening balance equity ({money(e.balanceCents)})</h3>
        <Table head={['Line', 'Amount', '']} rows={[
          ...t.rows.filter(r => r.openingCents !== 0).map(r => [r.name, money(r.openingCents), r.differenceCents == null ? 'no real figure yet' : r.differenceCents ? `off by ${money(r.differenceCents)}` : 'matches']),
          ...(e.otherCents ? [['Entries other than the opening', money(e.otherCents), 'look at account 3000 in the trial balance']] : []),
          [<strong key="t">Total</strong>, <strong key="a">{money(e.balanceCents)}</strong>, `${money(e.explainedCents)} backed by real figures, ${money(e.differenceCents)} off, ${money(e.uncheckedCents)} not checked`],
        ]} />
      </div>

      {c.confirmed ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-green-400">Confirmed as real{c.confirmed.reason ? ` (${c.confirmed.reason})` : ''}.<button className={btn2} onClick={() => post({ action: 'unconfirm' }, 'Taken back.')}>Take it back</button></div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <input className="input w-80" value={reason} onChange={x => setReason(x.target.value)} placeholder="Reason, if something is off or not checked" aria-label="Reason" />
          <button className={btn} onClick={() => post({ action: 'confirm', entryId: t.entryId, reason }, 'Confirmed.')}>These are real</button>
        </div>
      )}
      {msg && <p className="text-sm text-gray-300" role="status">{msg}</p>}
    </div>
  );
}

export default function StartPage() {
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    const r = await api<Data>('/api/books/start');
    if (r.ok) setD(r.data); else setErr(r.data.error ?? 'Could not load');
  }, []);
  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);
  return (
    <BooksShell title="Start for real">
      {err && <p className="text-sm text-red-400">{err}</p>}
      {!d && !err && <p className="text-sm text-gray-500">Loading...</p>}
      {d && (
        <div className="space-y-8">
          <Leftovers c={d.check} />
          <Marks rows={d.check.sources} reload={load} />
          <Clean c={d.check} reload={load} />
          <section className="space-y-3">
            <h2 className="text-base font-semibold text-gray-100">4. Opening balances against the real figures</h2>
            {d.tieOut ? <TieOutView key={d.tieOut.entryId} t={d.tieOut} c={d.check} onChange={() => void load()} />
              : <p className="text-sm text-gray-400">No opening is saved. On or after {d.check.realGoLive}, type the December 31 balances on the <a className="underline" href="/books/opening">Opening balances</a> tab and come back here.</p>}
          </section>
        </div>
      )}
    </BooksShell>
  );
}
