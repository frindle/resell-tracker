'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { BooksShell, Table, api, money } from '../ui';

type Row = { id: number; orderId: number; amountCents: number; payee: string; date: string; paid: boolean; paidDate: string | null; order: { platform: string; orderNumber: string | null } | null };
type Payee = { payee: string; paidCents: number; owedCents: number; count: number };
type Data = { owed: Row[]; paid: Row[]; year: number; payees: Payee[] };

/** Commissions owed to people for orders they placed for the business, and the per-payee totals for year-end forms. */
export default function CommissionsPage() {
  const [d, setD] = useState<Data | null>(null);
  const [year, setYear] = useState(new Date().getFullYear());
  const [err, setErr] = useState('');
  // State is set in the .then callback, not synchronously in the effect (react-hooks/set-state-in-effect).
  const load = useCallback(() => api<Data>(`/api/books/commissions?year=${year}`).then(r => {
    if (!r.ok) { setErr(r.data.error ?? 'could not load'); return; }
    setErr(''); setD(r.data);
  }), [year]);
  useEffect(() => { load(); }, [load]);

  const order = (c: Row) => <Link key="o" className="underline" href={`/orders/${c.orderId}#commissions`}>#{c.orderId}{c.order ? ` ${c.order.platform}` : ''}</Link>;
  const owedTotal = (d?.owed ?? []).reduce((n, c) => n + c.amountCents, 0);
  return (
    <BooksShell title="Owed commissions">
      {err && <div className="text-xs text-red-400">{err}</div>}
      <p className="text-xs text-gray-500">Add a commission on the order&apos;s page. It is paid by linking the bank debit that sent it (Bank feed, the row&apos;s More menu, &quot;Pay a commission&quot;); the amounts must match exactly.</p>
      <h2 className="text-base font-medium text-gray-100">Owed now: {money(owedTotal)}</h2>
      <Table head={['Recorded', 'Order', 'Payee', 'Amount']} rows={(d?.owed ?? []).map(c => [c.date, order(c), c.payee, money(c.amountCents)])} />
      <div className="flex items-center gap-3">
        <h2 className="text-base font-medium text-gray-100">Totals by payee, {year}</h2>
        <button className="text-xs text-blue-400" onClick={() => setYear(y => y - 1)}>◀ {year - 1}</button>
        <button className="text-xs text-blue-400" onClick={() => setYear(y => y + 1)}>{year + 1} ▶</button>
      </div>
      <p className="text-xs text-gray-500">Paid = bank rows posted in {year} (use this for year-end forms). Still owed = recorded in {year}, not yet paid.</p>
      <Table head={['Payee', 'Paid in year', 'Still owed', 'Commissions']} rows={(d?.payees ?? []).map(p => [p.payee, money(p.paidCents), money(p.owedCents), p.count])} />
      <h2 className="text-base font-medium text-gray-100">Paid</h2>
      <Table head={['Paid on', 'Order', 'Payee', 'Amount']} rows={(d?.paid ?? []).map(c => [c.paidDate ?? '', order(c), c.payee, money(c.amountCents)])} />
    </BooksShell>
  );
}
