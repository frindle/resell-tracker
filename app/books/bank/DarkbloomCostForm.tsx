'use client';

import { useEffect, useState } from 'react';
import { money } from '../ui';
import { BLOOM_CATEGORIES } from '@/lib/darkbloomPurchase';
import { RECEIPT_ACCEPT, checkReceiptBytes } from '@/lib/darkbloomReceipt';
import type { Txn } from './txnTypes';

type Cand = { id: number; date: string; amountCents: number; category: string | null; vendor: string | null; note: string | null; hasReceipt: boolean };
type Info = { configured: boolean; machines: { id: string; label: string }[]; listing: 'ok' | 'unconfigured' | 'unavailable'; candidates: Cand[] };

/**
 * "Darkbloom cost" on a bank row with no order: posts a cost entry to bloom-ledger with the receipt you attach (the row's
 * date and amount), or links the row to an entry the ledger already has. Undo voids an entry posted here, never a linked one.
 */
export default function DarkbloomCostForm({ row, onDone, onCancel }: { row: Pick<Txn, 'id' | 'postedDate' | 'amountCents'>; onDone: (msg: string) => unknown; onCancel: () => unknown }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [category, setCategory] = useState<string>('supplies');
  const [machineId, setMachineId] = useState('');
  const [description, setDescription] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileErr, setFileErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [anyway, setAnyway] = useState(false);

  useEffect(() => {
    let live = true;
    fetch(`/api/books/bank/transactions/${row.id}/darkbloom-cost`).then(r => r.json()).then(j => { if (live) setInfo(j as Info); }).catch(() => { if (live) setErr('could not reach the tracker'); });
    return () => { live = false; };
  }, [row.id]);

  // The same limits as the ledger: its file types and 10 MB, read from the bytes.
  async function pick(f: File | null) {
    setFile(null); setFileErr('');
    if (!f) return;
    const c = checkReceiptBytes(new Uint8Array(await f.arrayBuffer()));
    if (!c.ok) { setFileErr(c.error); return; }
    setFile(f);
  }
  async function send(form: FormData) {
    setBusy(true); setErr('');
    const r = await fetch(`/api/books/bank/transactions/${row.id}/darkbloom-cost`, { method: 'POST', body: form });
    const j = await r.json().catch(() => ({})) as { error?: string; candidates?: Cand[]; receipt?: string; note?: string | null; linked?: boolean };
    setBusy(false);
    if (r.ok) { onDone(j.linked ? 'Linked to the ledger entry' : j.receipt === 'uploaded' ? 'Posted to bloom-ledger with the receipt' : `Posted to bloom-ledger; the receipt will retry (${j.note ?? 'pending'})`); return; }
    if (r.status === 409 && j.candidates) { setInfo(i => (i ? { ...i, listing: 'ok', candidates: j.candidates! } : i)); }
    setErr(j.error ?? 'failed');
  }
  const post = () => { const f = new FormData(); f.set('mode', 'post'); f.set('category', category); f.set('machineId', machineId); f.set('description', description); if (anyway) f.set('postAnyway', '1'); if (file) f.set('receipt', file); return send(f); };
  const link = (id: number) => { const f = new FormData(); f.set('mode', 'link'); f.set('entryId', String(id)); return send(f); };
  const cands = info?.candidates ?? [];

  return (
    <div className="border border-gray-700 rounded-md p-3 space-y-2 text-sm">
      <div className="font-medium text-white">Darkbloom cost: post to bloom-ledger from row #{row.id}</div>
      <div className="text-xs text-gray-400">Date {row.postedDate} and amount {money(Math.abs(row.amountCents))} come from the row. Undo voids the entry posted here.</div>
      {info && !info.configured && <div className="text-xs text-amber-300">Set the bloom-ledger address and key first.</div>}
      {info?.listing === 'unavailable' && <div className="text-xs text-gray-400">The ledger's entries cannot be listed with this key, so a duplicate is not checked for; posting twice is blocked by the row's own reference only.</div>}
      {cands.length > 0 && (
        <div className="border border-amber-700 rounded-md p-2 space-y-1">
          <div className="text-xs text-amber-300">The ledger already has {cands.length === 1 ? 'an entry' : 'entries'} with this amount and date. Link instead of posting a second one:</div>
          {cands.map(c => (
            <div key={c.id} className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
              <span>#{c.id} {c.date} {money(c.amountCents)} {c.category ?? ''} {c.vendor ?? ''}{c.note ? ` - ${c.note.slice(0, 50)}` : ''}</span>
              <button disabled={busy} className="text-blue-400 disabled:opacity-50" onClick={() => link(c.id)}>Link to this entry</button>
            </div>
          ))}
          <label className="text-xs text-gray-400 inline-flex items-center gap-1"><input type="checkbox" checked={anyway} onChange={e => setAnyway(e.target.checked)} />These are different charges; post a new entry anyway</label>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs text-gray-400 space-y-1"><span>Category</span>
          <select className="input block" value={category} onChange={e => setCategory(e.target.value)}>{BLOOM_CATEGORIES.map(k => <option key={k} value={k}>{k}</option>)}</select></label>
        {category === 'hardware' && <label className="text-xs text-gray-400 space-y-1"><span>Machine</span>
          <select className="input block" value={machineId} onChange={e => setMachineId(e.target.value)}><option value="">(none)</option>{info?.machines.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</select></label>}
        <label className="text-xs text-gray-400 space-y-1"><span>Description</span>
          <input className="input block w-64" value={description} maxLength={1000} onChange={e => setDescription(e.target.value)} placeholder="what was bought" /></label>
        <label className="text-xs text-gray-400 space-y-1"><span>Receipt (PDF, JPEG, PNG, HEIC or WebP, up to 10 MB)</span>
          <input className="block text-xs" type="file" accept={RECEIPT_ACCEPT} onChange={e => { void pick(e.target.files?.[0] ?? null); }} /></label>
      </div>
      {fileErr && <div className="text-xs text-red-300">{fileErr}</div>}
      {err && <div className="text-xs text-red-300">{err}</div>}
      <div className="flex gap-2">
        <button disabled={busy || !info?.configured || !description.trim() || !file || (cands.length > 0 && !anyway)} className="bg-blue-600 text-white px-3 py-1 rounded-md disabled:opacity-50" onClick={post}>Post to ledger</button>
        <button className="text-gray-400" onClick={() => onCancel()}>Cancel</button>
      </div>
    </div>
  );
}
