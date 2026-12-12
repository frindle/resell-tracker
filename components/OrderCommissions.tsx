'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

type Row = { id: number; orderId: number; amountCents: number; payee: string; date: string; paid: boolean; paidDate: string | null };

const money = (c: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(c / 100);
/** "10", "10.5", "$10.00" -> cents; null when it is not a plain dollar amount with at most 2 decimals. */
function dollarsToCents(v: string): number | null {
  const m = /^\$?\s*(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  return m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : null;
}

/**
 * Commissions owed to a person for this order. They count against the order's profit at once. Until a bank debit is linked
 * to one (Books > Bank, the row's More menu) it is unpaid and can be edited or deleted.
 */
export default function OrderCommissions({ orderId }: { orderId: number }) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [amount, setAmount] = useState('');
  const [payee, setPayee] = useState('');
  const [date, setDate] = useState(''); // empty: the order's own day
  const [editing, setEditing] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // State is set in .then callbacks, not synchronously in the effect (react-hooks/set-state-in-effect).
  const load = useCallback(() => fetch(`/api/books/commissions?orderId=${orderId}`, { cache: 'no-store' })
    .then(async r => {
      const d = await r.json().catch(() => ({}));
      if (r.ok) setRows([...(d.owed ?? []), ...(d.paid ?? [])]);
      else setErr(d.error ?? `could not load (${r.status})`);
    }), [orderId]);
  useEffect(() => { load(); }, [load]);

  async function send(url: string, method: string, body?: unknown) {
    setBusy(true); setErr(null);
    try {
      const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(d.error ?? `failed (${r.status})`); return false; }
      await load();
      router.refresh(); // the order's P&L changed
      return true;
    } finally { setBusy(false); }
  }

  async function save() {
    const cents = dollarsToCents(amount);
    if (cents == null || cents <= 0) { setErr('Enter the amount in dollars, e.g. 10 or 10.50'); return; }
    const ok = editing == null
      ? await send('/api/books/commissions', 'POST', { orderId, amountCents: cents, payee, ...(date ? { date } : {}) })
      : await send(`/api/books/commissions/${editing}`, 'PATCH', { amountCents: cents, payee, ...(date ? { date } : {}) });
    if (ok) { setAmount(''); setPayee(''); setDate(''); setEditing(null); }
  }

  return (
    <div className="border-t border-gray-800 pt-6 space-y-2" id="commissions">
      <h2 className="text-sm font-medium text-gray-300">Commission owed</h2>
      <p className="text-xs text-gray-500">Someone placed this order for the business and is owed a commission. It counts against this order&apos;s profit right away and is paid later from a bank row.</p>
      {rows && rows.length > 0 && (
        <ul className="text-sm divide-y divide-gray-800 border border-gray-800 rounded-md">
          {rows.map(r => (
            <li key={r.id} className="flex items-center gap-3 px-3 py-2">
              <span className="flex-1">{r.payee}</span>
              <span className="text-gray-500 text-xs">{r.date}</span>
              <span className="font-medium">{money(r.amountCents)}</span>
              <span className={r.paid ? 'text-green-400 text-xs' : 'text-amber-300 text-xs'}>{r.paid ? `paid ${r.paidDate ?? ''}` : 'owed'}</span>
              {!r.paid && <button className="text-blue-400 text-xs" disabled={busy} onClick={() => { setEditing(r.id); setAmount((r.amountCents / 100).toFixed(2)); setPayee(r.payee); setDate(r.date); }}>Edit</button>}
              {!r.paid && <button className="text-red-400 text-xs" disabled={busy} onClick={() => { if (confirm('Delete this commission?')) send(`/api/books/commissions/${r.id}`, 'DELETE'); }}>Delete</button>}
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2 flex-wrap items-center text-sm">
        <input className="input w-28" inputMode="decimal" placeholder="Amount $" value={amount} onChange={e => setAmount(e.target.value)} aria-label="Commission amount in dollars" />
        <input className="input w-56" maxLength={80} placeholder="Payee name" value={payee} onChange={e => setPayee(e.target.value)} aria-label="Payee" />
        <input className="input w-36" type="date" value={date} onChange={e => setDate(e.target.value)} aria-label="Date earned (blank: the order's date)" title="Date earned (blank: the order's date)" />
        <button className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md disabled:opacity-50" disabled={busy || !amount || !payee.trim()} onClick={save}>
          {editing == null ? 'Add commission owed' : 'Save commission'}
        </button>
        {editing != null && <button className="text-gray-400 text-xs" onClick={() => { setEditing(null); setAmount(''); setPayee(''); setDate(''); setErr(null); }}>Cancel</button>}
      </div>
      {err && <div className="text-xs text-red-400">{err}</div>}
    </div>
  );
}
