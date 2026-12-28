'use client';

import { useCallback, useEffect, useState } from 'react';
import type { HandItem, UnreadItem, YearEndPayload } from '@/lib/books/yearEnd/snapshot';
import { BooksShell, Table, api, money } from '../ui';

type Head = { id: number; asOf: string; takenAt: string; trigger: string; hash: string };
type Snap = { id: number; asOf: string; hash: string; intact: boolean; trigger: string; payload: YearEndPayload; items: HandItem[] };

const when = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' });
const btn = 'bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-3 py-1.5 rounded-md';

function Section({ title, total, open, children }: { title: string; total?: number; open?: boolean; children: React.ReactNode }) {
  return (
    <details open={open} className="space-y-2">
      <summary className="cursor-pointer text-sm font-medium text-gray-300">{title}{total != null && <span className="text-white"> {money(total)}</span>}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}

function AddFigure({ snap, item, onSaved }: { snap: Snap; item: UnreadItem; onSaved: () => void }) {
  const [v, setV] = useState('');
  const [err, setErr] = useState('');
  const last = snap.items.filter(i => i.key === item.key).at(-1);
  async function save() {
    const n = Number(v.replace(/[$,\s]/g, ''));
    if (!v.trim() || !Number.isFinite(n)) { setErr('Type an amount'); return; }
    const r = await api('/api/books/year-end/items', 'POST', { snapshotId: snap.id, key: item.key, label: item.label, amountCents: Math.round(n * 100), date: snap.asOf });
    if (!r.ok) { setErr(r.data.error ?? 'Not saved'); return; }
    setV(''); setErr(''); onSaved();
  }
  return (
    <li className="border border-gray-800 rounded-md p-3 space-y-2">
      <div className="text-sm text-gray-200">{item.label}</div>
      <div className="text-xs text-gray-400">{item.why}</div>
      {item.amount && (
        <div className="flex flex-wrap items-center gap-2">
          {last && <span className="text-sm text-green-400">{money(last.amountCents)} added {when(last.createdAt)}</span>}
          <input className="input w-36 text-right" value={v} onChange={e => setV(e.target.value)} placeholder="0.00" aria-label={`Amount for ${item.label}`} />
          <button className="border border-gray-600 text-gray-200 text-sm px-3 py-1.5 rounded-md" onClick={save}>{last ? 'Replace' : 'Add'}</button>
          {err && <span className="text-xs text-red-400">{err}</span>}
        </div>
      )}
    </li>
  );
}

export default function YearEndPage() {
  const [list, setList] = useState<Head[] | null>(null);
  const [today, setToday] = useState('');
  const [asOf, setAsOf] = useState('');
  const [snap, setSnap] = useState<Snap | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const open = useCallback(async (id: number) => {
    const r = await api<Snap>(`/api/books/year-end?id=${id}`);
    if (r.ok) setSnap(r.data); else setMsg(r.data.error ?? 'Could not open the snapshot');
  }, []);
  const load = useCallback(async (show?: number) => {
    const r = await api<{ today: string; snapshots: Head[] }>('/api/books/year-end');
    if (!r.ok) { setMsg(r.data.error ?? 'Could not load'); setList([]); return; }
    setList(r.data.snapshots); setToday(r.data.today);
    const id = show ?? r.data.snapshots[0]?.id;
    if (id) await open(id);
  }, [open]);
  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);

  async function take() {
    setBusy(true); setMsg('Reading orders, balances and payouts...');
    const r = await api<{ id: number; asOf: string }>('/api/books/year-end', 'POST', asOf ? { asOf } : {});
    setBusy(false);
    setMsg(r.ok ? `Snapshot ${r.data.id} saved for ${r.data.asOf}.` : `Not saved: ${r.data.error}`);
    if (r.ok) await load(r.data.id);
  }

  const p = snap?.payload;
  const t = p?.totals;
  const order = (r: { orderId: number; orderNumber: string | null }) => <a key="o" className="underline" href={`/orders/${r.orderId}`}>{r.orderNumber ?? `#${r.orderId}`}</a>;
  return (
    <BooksShell title="Year end">
      <p className="text-sm text-gray-400 max-w-3xl">Freezes what is on hand, what groups owe and every account balance. One is saved by itself on December 31 at 11:55 pm Los Angeles time. Each press saves a new record; a saved one can never be changed, and nothing in the books or your orders is touched.</p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-gray-400 space-y-1"><span className="block">As of</span><input type="date" className="input" value={asOf || today} max={today} onChange={e => setAsOf(e.target.value)} /></label>
        <button className={btn} disabled={busy} onClick={take}>{busy ? 'Taking snapshot...' : 'Take snapshot'}</button>
        {msg && <span className="text-sm text-gray-300" role="status">{msg}</span>}
      </div>

      {list && list.length === 0 && <div className="text-sm text-gray-500">No snapshot yet.</div>}
      {list && list.length > 0 && (
        <Table head={['Snapshot', 'As of', 'Taken', 'How', '']} rows={list.map(s => [
          <button key="o" className={`underline ${snap?.id === s.id ? 'text-white' : 'text-blue-400'}`} onClick={() => open(s.id)}>{s.id}</button>, s.asOf, when(s.takenAt), s.trigger === 'scheduled' ? 'Automatic' : 'Button',
          <a key="c" className="underline text-blue-400" href={`/api/books/year-end?id=${s.id}&format=csv`}>CSV</a>,
        ])} />
      )}

      {p && t && snap && (
        <div className="space-y-5">
          <div>
            <h2 className="text-base font-semibold text-gray-100">Snapshot {snap.id}, as of {p.asOf}</h2>
            <p className="text-xs text-gray-500">Taken {when(p.takenAt)}{p.late ? ', after the day itself: orders are read as they stood when it was taken' : ''}. Fingerprint {snap.hash.slice(0, 16)}{snap.intact ? '' : ' (DOES NOT MATCH THE RECORD)'}.</p>
          </div>
          <Table head={['What', 'Amount', 'Count']} rows={[
            ['Goods on hand, at cost', money(t.goods), p.goods.length], ['Gift cards on hand, at cost', money(t.giftCards), p.giftCards.length],
            ['Owed by groups', money(t.owed), p.owed.length], ['Of that, the group has not confirmed it has the goods', money(t.owedNotReceived), p.owed.filter(r => r.groupHas !== 'yes').length],
            ['Payouts sent, not seen in the bank', money(t.undeposited), p.undeposited.length], ['Refunds to come', money(t.refunds), p.refunds.length], ['Cashback to come (expected, less linked credits)', money(t.cashback), p.cashback.reduce((n, r) => n + r.orders, 0)],
            ['Unpaid commissions', money(t.commissions), p.commissions.length],
          ]} />

          <section className="space-y-2">
            <h3 className="text-sm font-medium text-gray-300">Account balances</h3>
            <Table head={['Account', 'Balance', 'Balance date', 'From']} rows={p.balances.map(b => [b.name, money(b.cents), b.date, b.source])} />
            <p className="text-xs text-gray-500">Money owed on cards and loans is negative.</p>
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium text-amber-300">Add or check by hand ({p.unread.length})</h3>
            <ul className="grid gap-2 md:grid-cols-2">{p.unread.map(u => <AddFigure key={u.key} snap={snap} item={u} onSaved={() => open(snap.id)} />)}</ul>
          </section>

          <Section title="Goods on hand" total={t.goods}><Table head={['Order', 'Date', 'Store', 'Item', 'Cost', 'Note']} rows={p.goods.map(r => [order(r), r.day, r.store, r.item, money(r.cents), [r.note, r.chargedMoreCents ? `Card was charged ${money(r.chargedMoreCents)} more` : ''].filter(Boolean).join('. ')])} /></Section>
          <Section title="Gift cards on hand" total={t.giftCards}><Table head={['Order', 'Date', 'Store', 'Item', 'Cost', 'Note']} rows={p.giftCards.map(r => [order(r), r.day, r.store, r.item, money(r.cents), r.note])} /></Section>
          <Section title="Owed by groups" total={t.owed}><Table head={['Group', 'Order', 'Date', 'Item', 'Owed', 'Cost', 'Group has it', 'Note']} rows={p.owed.map(r => [r.group, order(r), r.day, r.item, money(r.cents), money(r.costCents), r.groupHas, r.note])} /></Section>
          <Section title="Payouts sent, not seen in the bank" total={t.undeposited}><Table head={['Group', 'Order', 'Paid about', 'Amount']} rows={p.undeposited.map(r => [r.group, order(r), r.day, money(r.cents)])} /></Section>
          <Section title="Refunds to come" total={t.refunds}><Table head={['Order', 'Date', 'Store', 'Amount', 'Note']} rows={p.refunds.map(r => [order(r), r.day, r.store, money(r.cents), r.note])} /></Section>
          <Section title="Cashback to come" total={t.cashback}><Table head={['From', 'Kind', 'Expected', 'Linked to bank rows', 'Still open']} rows={p.cashback.map(r => [r.source, r.kind, money(r.expectedCents), money(r.receivedCents), money(r.openCents)])} /></Section>
          <Section title="Unpaid commissions" total={t.commissions}><Table head={['Person', 'Order', 'Date', 'Amount']} rows={p.commissions.map(r => [r.payee, order({ orderId: r.orderId, orderNumber: null }), r.day, money(r.cents)])} /></Section>
        </div>
      )}
    </BooksShell>
  );
}
