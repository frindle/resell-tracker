'use client';

import { useCallback, useEffect, useState } from 'react';
import type { YearView } from '@/lib/books/taxYear/service';
import type { TaxGroup } from '@/lib/books/taxYear/salesTax';
import { BooksShell, Table, api, money } from '../ui';

type View = Omit<YearView, 'lines' | 'ties'> & { unexplainedCount: number; unexplainedCents: number; ties: (YearView['ties'][number] & { count: number })[] };

const Csv = ({ f }: { f: string }) => <a className="text-xs underline text-blue-400" href={`/api/books/tax-year?file=${f}`}>CSV</a>;
const Head = ({ children, f }: { children: React.ReactNode; f?: string }) => <div className="flex gap-3 items-baseline"><h2 className="text-base font-semibold text-gray-100">{children}</h2>{f && <Csv f={f} />}</div>;
const dollars = (c: number | null) => (c == null ? '' : (c / 100).toFixed(2));

function Worksheet({ s, startOpen }: { s: YearView['resell']; startOpen: boolean }) {
  return (
    <div className="space-y-2">
      <div className="flex gap-3 items-baseline"><h3 className="text-sm font-medium text-gray-200">{s.business === 'resell' ? 'Resell' : 'Darkbloom'}</h3><Csv f={`schedule-c-${s.business}`} /></div>
      <Table head={['Line', 'Description', 'Amount']} rows={[
        ['1', 'Gross receipts or sales', money(s.line1Cents)], ['2', 'Returns and allowances', money(s.line2Cents)], ['4', 'Cost of goods sold', money(s.line4Cents)], ['5', 'Gross profit', money(s.line5Cents)],
        ['6', 'Other income', money(s.line6Cents)], ['7', 'Gross income', money(s.line7Cents)], ...s.expenses.map(e => [e.line, e.label, money(e.cents)]),
        ['28', 'Total expenses', money(s.line28Cents)], [<strong key="n">31</strong>, <strong key="d">Net profit or loss</strong>, <strong key="a">{money(s.line31Cents)}</strong>],
        ...(s.business === 'resell' ? [
          ['35', 'Inventory at start of year', <span key="s">{money(s.partIII.beginInventoryCents)}{startOpen && <span className="block text-amber-300 text-xs">not final, see the question above</span>}</span>],
          ['36', 'Purchases (worked out)', money(s.partIII.purchasesCents)], ['41', 'Inventory at end of year', money(s.partIII.endInventoryCents)],
        ] : []),
      ]} />
    </div>
  );
}

function StartStock({ v, reload }: { v: View; reload: () => void }) {
  const [total, setTotal] = useState(dollars(v.startInventory.answer.startCents));
  const [left, setLeft] = useState(dollars(v.startInventory.answer.untrackedLeftCents));
  const [msg, setMsg] = useState('');
  const cents = (x: string) => { const n = Number(x.replace(/[$,\s]/g, '')); return !x.trim() ? null : Number.isFinite(n) ? Math.round(n * 100) : undefined; };
  async function save() {
    const a = cents(total), b = cents(left);
    if (a === undefined || b === undefined) { setMsg('Type an amount'); return; }
    const r = await api('/api/books/tax-year', 'POST', { startCents: a, untrackedLeftCents: b });
    setMsg(r.ok ? 'Saved.' : `Not saved: ${r.data.error}`);
    if (r.ok) reload();
  }
  const more = (v.startInventory.untrackedCents ?? 0) > 0;
  return (
    <div className="flex flex-wrap items-end gap-3 border border-gray-800 rounded-md p-3">
      <label className="text-xs text-gray-400 space-y-1"><span className="block">In stock on January 1, {v.year}, at cost (0 = none)</span><input className="input w-40 text-right" value={total} onChange={e => setTotal(e.target.value)} placeholder="not known" /></label>
      <span className="text-xs text-gray-500 pb-2">Orders in the app show {money(v.startInventory.trackedCents)}</span>
      {more && <label className="text-xs text-gray-400 space-y-1"><span className="block">Of the {money(v.startInventory.untrackedCents)} with no order, left on December 31</span><input className="input w-40 text-right" value={left} onChange={e => setLeft(e.target.value)} placeholder="not known" /></label>}
      <button className="border border-gray-600 text-gray-200 text-sm px-3 py-1.5 rounded-md" onClick={save}>Save</button>
      {msg && <span className="text-sm text-gray-300" role="status">{msg}</span>}
    </div>
  );
}

const taxRows = (g: TaxGroup[]) => g.map(x => [x.key === 'unknown' ? 'State not readable' : x.key, x.orders, money(x.taxCents), x.unknown || '']);

export default function TaxYearPage() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    const r = await api<View>('/api/books/tax-year');
    if (r.ok) { setV(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not work out the year');
  }, []);
  useEffect(() => { const t = setTimeout(() => { void load(); }, 0); return () => clearTimeout(t); }, [load]);
  if (!v) return <BooksShell title="2026 taxes">{err ? <p className="text-sm text-red-400">{err}</p> : <p className="text-sm text-gray-500">Working out the year...</p>}</BooksShell>;
  const t = v.salesTax, lo = t.leftOut;
  return (
    <BooksShell title={`${v.year} taxes`}>
      <div className="space-y-8">
        <p className="text-sm text-gray-400 max-w-3xl">Worked out from your {v.year} orders, costs, returns, rewards, commissions, bank rows and Darkbloom months each time you open this page. It is separate from the live books that start January 1, {v.year + 1}, and cannot change them. An estimate for your accountant to review, not a return. Nothing is filed or sent.</p>
        {v.errors.length > 0 && <div className="text-sm border border-red-800 rounded-md p-3 text-red-300">Some entries could not be worked out: {v.errors.slice(0, 5).join('; ')}</div>}

        <section className="space-y-3">
          <Head>Open questions ({v.questions.length})</Head>
          <StartStock key={`${v.startInventory.answer.startCents}|${v.startInventory.answer.untrackedLeftCents}`} v={v} reload={load} />
          <ul className="grid gap-2 md:grid-cols-2">{v.questions.map(q => <li key={q.key} className="border border-gray-800 rounded-md p-3"><div className="text-sm text-amber-200">{q.label}</div><div className="text-xs text-gray-400 mt-1">{q.detail}</div></li>)}</ul>
        </section>

        <section className="space-y-3">
          <Head f="journal">Schedule C worksheets</Head>
          <div className="grid gap-4 lg:grid-cols-2"><Worksheet s={v.resell} startOpen={v.startInventory.answer.startCents == null} /><Worksheet s={v.darkbloom} startOpen={false} /></div>
          <ul className="text-xs text-gray-500 list-disc pl-5">{v.resell.notes.map(n => <li key={n}>{n}</li>)}</ul>
        </section>

        <section className="space-y-3">
          <Head f="inventory">Inventory on December 31, {v.year}: {money(v.inventory.totalCents)}</Head>
          {v.ties.length === 0 && <p className="text-sm text-gray-400">No year-end snapshot to compare with yet.</p>}
          {v.ties.map(x => (
            <details key={x.name}>
              <summary className="cursor-pointer text-sm text-gray-300">{x.name}: {money(x.otherCents)}. {x.count === 0 ? 'Every order agrees.' : `${x.count} order${x.count === 1 ? '' : 's'} differ.`}</summary>
              {x.count > 0 && <div className="mt-2"><Table head={['Order', 'Here', 'There', 'Difference']} rows={x.differences.map(d => [<a key="o" className="underline" href={`/orders/${d.orderId}`}>{d.label}</a>, money(d.viewCents), money(d.otherCents), money(d.viewCents - d.otherCents)])} /></div>}
            </details>
          ))}
          <details><summary className="cursor-pointer text-sm text-gray-300">{v.inventory.lots.length} lots</summary>
            <div className="mt-2 max-h-96 overflow-y-auto"><Table head={['Order', 'Bought', 'Value']} rows={v.inventory.lots.map(l => [l.orderId == null ? l.label : <a key="o" className="underline" href={`/orders/${l.orderId}`}>{l.label}</a>, l.acquired, money(l.valueCents)])} /></div></details>
        </section>

        <section className="space-y-3">
          <Head f="unexplained">Unexplained bank rows ({v.unexplainedCount}, {money(v.unexplainedCents)})</Head>
          {v.ignoredRows > 0 && <p className="text-xs text-gray-500">Not counted: {v.ignoredRows} row{v.ignoredRows === 1 ? '' : 's'} you marked as ignored ({money(v.ignoredCents)}).</p>}
          <Table head={['Account', 'First row', 'Last row', 'Rows', 'Unexplained', '']} rows={v.coverage.map(c => [c.name, c.first ?? '', c.last ?? '', c.rows, c.open || '', c.gap && <span key="g" className="text-amber-300">{c.gap}</span>])} />
          <div className="max-h-96 overflow-y-auto"><Table head={['Date', 'Account', 'Description', 'Amount', 'Why it is here']} rows={v.unexplained.map(r => [r.postedDate, r.accountName, r.description, money(r.amountCents), r.reason])} /></div>
          {v.unexplainedCount > v.unexplained.length && <p className="text-xs text-gray-500">The first {v.unexplained.length} are shown; the CSV has all of them.</p>}
        </section>

        <section className="space-y-3">
          <Head f="sales-tax">Sales tax paid on orders sold to groups: {money(t.taxCents)}</Head>
          <p className="text-sm text-gray-300">{t.orders} orders. <span className={t.unknownOrders ? 'text-amber-300' : ''}>Tax is unknown on {t.unknownOrders}</span>{t.unknownOrders ? ` (cost ${money(t.unknownCostCents)}${t.unknownGiftCardOrders ? `, ${t.unknownGiftCardOrders} of them gift cards` : ''})` : ''}. {t.zeroOrders} show no tax.{t.returnedWithTax ? ` ${t.returnedWithTax} with tax had a refunded return; the tax given back is not recorded, so it is still in the total.` : ''}</p>
          <p className="text-xs text-gray-500">Left out: {lo.personal} personal or blocked, {lo.darkbloom} Darkbloom, {lo.cancelled} cancelled, {lo.noGroup} with no group, {lo.notSold} with a group but no sale price, {lo.paidByPerson} paid for by a person.</p>
          <div className="grid gap-4 lg:grid-cols-3">
            <Table head={['Store', 'Orders', 'Tax', 'Unknown']} rows={taxRows(t.byStore)} />
            <Table head={['Shipped to', 'Orders', 'Tax', 'Unknown']} rows={taxRows(t.byState)} />
            <Table head={['Month', 'Orders', 'Tax', 'Unknown']} rows={taxRows(t.byMonth)} />
          </div>
        </section>

        <section className="space-y-3">
          <Head f="accountant">Ask your accountant</Head>
          <p className="text-xs text-gray-500">What the books show, and what they cannot decide. Not tax advice.</p>
          <ol className="space-y-2">{v.accountant.map(a => <li key={a.topic} className="border border-gray-800 rounded-md p-3"><div className="text-sm font-medium text-gray-200">{a.topic}</div><p className="text-sm text-gray-400 mt-1">{a.fact}</p><p className="text-sm text-gray-200 mt-1">{a.ask}</p></li>)}</ol>
        </section>
      </div>
    </BooksShell>
  );
}
