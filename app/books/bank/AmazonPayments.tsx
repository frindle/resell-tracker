'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../ui';

type Status = { at: string; reason: string | null; rows: number } | null;
type Result = { rows: number; added: number; skipped: number; unsigned?: number; unreadCard?: number; reason: string | null };
const REASONS: Record<string, string> = {
  checkpoint: 'Amazon showed a verification page, nothing stored', 'sign-in': 'that is a sign-in page, nothing stored',
  'no-rows': 'no readable charge rows found', layout: 'the page layout was not recognized (order number or amount before the card), nothing kept',
};

/** Paste (or upload) Amazon's Your Payments page; the rows link Amazon bank charges to orders. Pages add up. */
export default function AmazonPayments({ onChanged }: { onChanged: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState('');
  const [info, setInfo] = useState<{ status: Status; stored: number } | null>(null);
  const loadInfo = useCallback(async () => { const r = await api<{ status: Status; stored: number }>('/api/books/bank/amazon-payments'); if (r.ok) setInfo(r.data); }, []);
  useEffect(() => { loadInfo(); }, [loadInfo]);
  const send = async (body: string) => {
    setBusy(true); setErr(''); setRes(null);
    const r = await api<{ result?: Result }>('/api/books/bank/amazon-payments', 'POST', { text: body });
    setBusy(false);
    if (!r.ok || !r.data.result) { setErr(`Could not read that page: ${r.data.error ?? 'error'}. Check what you pasted and try again.`); return; }
    setRes(r.data.result); setText(''); await loadInfo(); onChanged();
  };
  return (
    <details className="border border-gray-800 rounded-md p-3 space-y-2">
      <summary className="text-sm font-medium text-white cursor-pointer py-3">Amazon Your Payments</summary>
      <p className="text-xs text-gray-400">Open amazon.com/cpe/yourpayments/transactions, select all, copy, and paste here. The list has pages: paste each one in turn, repeated rows are dropped. Charges then link to their orders on the next matching pass.</p>
      <textarea aria-label="Amazon Your Payments page text" className="input w-full h-32 font-mono text-xs" placeholder="Paste the page text" value={text} onChange={e => setText(e.target.value)} />
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={busy || !text.trim()} className="px-3 py-1 min-h-11 sm:min-h-0 rounded-md border border-gray-600 text-sm text-white disabled:opacity-50" onClick={() => send(text)}>{busy ? 'Reading...' : 'Add this page'}</button>
        <label className="text-xs text-gray-400 inline-flex items-center gap-2">or a saved .html file:
          <input type="file" accept=".html,.htm,text/html" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) await send(await f.text()); }} /></label>
      </div>
      {err && <div role="alert" className="text-xs text-red-400">{err}</div>}
      {res && <div className="text-xs text-gray-300">{res.reason ? (REASONS[res.reason] ?? res.reason) : `${res.rows} row${res.rows === 1 ? '' : 's'} read, ${res.added} new, ${res.rows - res.added} already stored`}{res.skipped ? `, ${res.skipped} skipped (a charge naming several orders or no date)` : ''}{res.unsigned ? `, ${res.unsigned} skipped because the amount had no +/- sign` : ''}{res.unreadCard ? `, ${res.unreadCard} skipped because the card was not recognized (no "ending in" or masked number)` : ''}</div>}
      {info && <div className="text-xs text-gray-400">{info.stored} charge row{info.stored === 1 ? '' : 's'} stored. {info.status ? `Last capture ${new Date(info.status.at).toLocaleString()}: ${info.status.rows} row${info.status.rows === 1 ? '' : 's'}${info.status.reason ? ` (${info.status.reason})` : ''}.` : 'Nothing captured yet.'}</div>}
    </details>
  );
}
