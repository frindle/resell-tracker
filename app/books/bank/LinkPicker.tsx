'use client';

import { useEffect, useState } from 'react';
import { money } from '../ui';
import { linkBody } from '@/lib/books/bank/acceptOptions';
import type { LinkCandidate } from '@/lib/books/bank/linkCandidates';
import type { Txn } from './txnTypes';

/**
 * The Link box of a bank row: type an order number, #id, r#return, or words of the item or shop, and pick from the orders
 * (or returns and sales, for a credit) the link would take, best fits first. Enter links what was typed, as before, so
 * t#row (a transfer) and anything the list does not show still work.
 */
export default function LinkPicker({ t, onPick, focus = false }: { t: Txn; onPick: (body: Record<string, unknown>) => void; focus?: boolean }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<LinkCandidate[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (/^t#/i.test(q.trim())) { setItems([]); return; } // a transfer partner is a bank row, not an order
    const ctl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/books/bank/transactions/${t.id}/link-candidates?q=${encodeURIComponent(q.trim())}`, { signal: ctl.signal, cache: 'no-store' });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { setErr(d.error ?? `could not load (${r.status})`); setItems([]); return; }
        setErr(null); setItems(d.candidates ?? []);
      } catch (e) { if ((e as Error).name !== 'AbortError') { setErr('could not load'); setItems([]); } }
    }, q ? 250 : 0);
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [q, t.id]);

  const amount = (c: LinkCandidate) => c.cents == null ? 'amount not known' : c.maxCents != null ? `${money(c.cents)}–${money(c.maxCents)}` : money(c.cents);
  const fits = (c: LinkCandidate) => c.cents != null && Math.abs(t.amountCents) >= c.cents && Math.abs(t.amountCents) <= (c.maxCents ?? c.cents);

  return (
    <form className="space-y-1" onSubmit={e => { e.preventDefault(); if (q.trim()) onPick(linkBody(q)); }}>
      <div className="flex gap-1">
        <input className="input w-52" value={q} onChange={e => setQ(e.target.value)} autoFocus={focus}
          placeholder={t.amountCents < 0 ? 'order no., #id, item or t#row' : 'order no., #id, r#return, item or t#row'} />
        <button type="submit" className="text-blue-400">Link</button>
      </div>
      {err && <div className="text-red-400">{err}</div>}
      {items == null
        ? <div className="text-gray-500">Loading…</div>
        : items.length === 0
          ? <div className="text-gray-500">{q.trim() ? 'Nothing open matches; Enter links what you typed.' : 'Nothing open near this row; type to search.'}</div>
          : <ul className="max-h-64 overflow-y-auto divide-y divide-gray-800 border border-gray-800 rounded">
              {items.map(c => (
                <li key={c.key}>
                  <button type="button" className="w-full text-left px-1.5 py-1 hover:bg-gray-800" onClick={() => onPick(c.body)}
                    title={c.kind === 'charge' ? 'Links this charge to the order' : c.kind === 'refund' ? "Links this credit to the return's refund" : "Links this credit as the sale's payment"}>
                    <div className="flex justify-between gap-2">
                      <span className="text-blue-300">{c.returnId != null ? `r#${c.returnId} on #${c.orderId}` : `#${c.orderId}`} <span className="text-gray-400">{c.platform}</span></span>
                      <span className={fits(c) ? 'text-green-400' : 'text-gray-300'}>{amount(c)}</span>
                    </div>
                    <div className="text-gray-500 truncate">{[c.day, c.orderNumber, c.item].filter(Boolean).join(' · ')}</div>
                    {c.tags.length > 0 && <div className="text-amber-300">{c.tags.join(', ')}</div>}
                  </button>
                </li>
              ))}
            </ul>}
    </form>
  );
}
