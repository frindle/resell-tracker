'use client';

// Buy today: what the signed-in person can buy now, best first, and why the rest has to wait.
// Nothing here buys, reserves or messages anyone. The button only opens the store's page.
import { useCallback, useEffect, useState } from 'react';
import type { BuyToday } from '@/lib/buyToday/load';
import type { BlockedRow, BuyRow } from '@/lib/buyToday/plan';
import { isShortlink } from '@/lib/linkClean';
import { goHref } from '@/lib/portalPicker';
import BuySettings from './BuySettings';

const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

function payText(r: BuyRow): string {
  const pay = r.pay ? `usually pays you in ${r.pay.median} days (slow ones ${r.pay.slow})` : 'payment time unknown';
  const short = r.short ? (r.short.rate === 0 ? `no short payments in ${r.short.orders} orders` : `paid short on ${Math.round(r.short.rate * 100)}% of ${r.short.orders} orders`) : 'short-pay risk unknown';
  return `${r.groupName} ${pay}; ${short}.`;
}

function Row({ r, n }: { r: BuyRow; n: number }) {
  const facts: [string, React.ReactNode][] = [
    ['Buy', `${r.quantity} at ${usd(r.price)}`],
    ['Card', `${r.card.name}${r.card.last4 ? ` ··${r.card.last4}` : ''}`],
    ['Portal', r.portal ? `${r.portal.name} ${r.portal.rate}${r.portal.points ? ' in points' : ''}` : 'None known'],
    ['Group', <a key="g" href={r.groupHref} className="text-blue-400 hover:text-blue-300">{r.groupName}</a>],
  ];
  return (
    <li className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-gray-500">{n}. {r.store}</p>
          <h2 className="font-medium text-white leading-snug break-words">{r.title}</h2>
        </div>
        <div className="text-right shrink-0">
          <p className="text-lg font-semibold text-green-400 tabular-nums">{usd(r.profitTotal)}</p>
          <p className="text-xs text-gray-400 tabular-nums">{usd(r.profitEach)} each</p>
        </div>
      </div>
      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-2 text-sm">
        {facts.map(([k, v]) => <div key={k} className="min-w-0"><dt className="text-xs text-gray-500">{k}</dt><dd className="text-gray-200 break-words">{v}</dd></div>)}
      </dl>
      <p className="text-sm text-gray-300">{r.why}</p>
      {(r.costcoCash > 0 || r.card.points > 0) && (
        <p className="text-xs text-gray-400">Not counted in profit: {[r.costcoCash > 0 ? `${usd(r.costcoCash)} Costco reward` : '', r.card.points > 0 ? `${r.card.points.toLocaleString('en-US')} points` : ''].filter(Boolean).join(', ')}.</p>
      )}
      <p className="text-xs text-gray-400">{payText(r)}</p>
      {r.checkedAt != null && <p className="text-xs text-green-400">In stock at {usd(r.price)} on {r.store}’s page at {new Date(r.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>}
      {r.notes.length > 0 && <ul className="text-xs text-amber-300 space-y-0.5">{r.notes.map(x => <li key={x}>{x}.</li>)}</ul>}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* The profit counts the portal's cash back, so the portal is the main button whenever there is some. */}
        <a href={r.url} target="_blank" rel="noopener noreferrer" className={`${r.portal && r.portal.back > 0 ? 'order-2 text-blue-400 hover:text-blue-300 py-2' : 'bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded-md'} text-sm`}>{isShortlink(r.url) ? `Open ${r.groupName}'s link` : r.portal && r.portal.back > 0 ? `Open at ${r.store} without it` : `Open at ${r.store}`}</a>
        {r.portal && <a href={goHref({ url: r.url, src: r.group, merchant: r.store, value: r.price })} className={`${r.portal.back > 0 ? 'order-1 bg-blue-600 hover:bg-blue-500 text-white px-4 py-2 rounded-md' : 'text-blue-400 hover:text-blue-300 py-2'} text-sm`}>Go through {r.portal.name}</a>}
      </div>
    </li>
  );
}

function Blocked({ b, onMine }: { b: BlockedRow; onMine: (orderId: number) => void }) {
  return (
    <li className="py-3 space-y-1">
      <div className="flex justify-between gap-3">
        <p className="text-sm text-gray-200 break-words min-w-0">{b.title}</p>
        {b.profitEach != null && b.profitEach > 0 && <p className="text-xs text-gray-500 shrink-0 tabular-nums">{usd(b.profitEach)} each</p>}
      </div>
      {b.reasons.map(r => (
        <p key={r.code + r.text} className="text-xs text-gray-400">
          {r.text}.
          {r.cancelOrderId != null && <button onClick={() => onMine(r.cancelOrderId!)} className="ml-2 text-blue-400 hover:text-blue-300">I cancelled it myself</button>}
        </p>
      ))}
    </li>
  );
}

const BLOCKED_SHOWN = 25;

export default function BuyTodayPage() {
  const [data, setData] = useState<BuyToday | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [allBlocked, setAllBlocked] = useState(false);

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    try {
      const r = await fetch(`/api/buy-today${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error);
      setData(j); setError('');
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'The buy list could not be loaded');
    } finally { setBusy(false); }
  }, []);

  useEffect(() => { queueMicrotask(() => load()); }, [load]);
  // The first load of a big group can take longer than one request waits.
  useEffect(() => {
    if (!data?.pending) return;
    const t = setTimeout(() => load(), 5000);
    return () => clearTimeout(t);
  }, [data, load]);

  // Prices and stock come from the store's own pages, read by this person's browser extension one at a time.
  const ready = !!data && !data.pending;
  const checking = data?.checking ?? 0;
  const asOf = data?.asOf;
  useEffect(() => {
    if (!ready || checking > 0) return;
    fetch('/api/buy-today/check', { method: 'POST' }).then(r => r.ok ? r.json() : null).then(j => { if (j?.checking > 0) load(); }).catch(() => { /* the list still shows, unchecked */ });
  }, [ready, checking, asOf, load]);
  useEffect(() => {
    if (checking === 0) return;
    const t = setTimeout(() => load(), 20_000);
    return () => clearTimeout(t);
  }, [data, checking, load]);

  async function mine(orderId: number) {
    const r = await fetch('/api/buy-today/cancels', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId }) }).catch(() => null);
    if (r?.ok) load(); else setError('That could not be saved');
  }

  const down = data?.groups.filter(g => g.state !== 'on') ?? [];
  const blocked = data?.blocked ?? [];
  return (
    <main className="max-w-3xl mx-auto px-4 py-6 space-y-5">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Buy today</h1>
          <p className="text-sm text-gray-400 mt-1">
            {data && !data.pending ? (data.rows.length ? `${data.rows.length} to buy, ${usd(data.totalProfit)} profit if you buy them all.` : 'Nothing worth buying right now.') : 'Loading your groups’ deals…'}
          </p>
        </div>
        <button onClick={() => load(true)} disabled={busy} className="text-sm text-gray-300 border border-gray-700 hover:border-gray-500 rounded-md px-3 py-1.5 disabled:opacity-50 shrink-0">{busy ? 'Loading' : 'Refresh'}</button>
      </header>

      {checking > 0 && <p role="status" className="text-sm text-gray-400">Checking stock and price on Amazon, about a minute per item: {checking} left.</p>}
      {error && <p role="alert" className="text-sm text-red-400">{error}.</p>}
      {data && !data.settingsSaved && <p className="text-sm text-amber-200 bg-amber-950/40 border border-amber-900 rounded-lg px-3 py-2">These stores are a guess from your past orders. Check your settings at the bottom of this page.</p>}
      {data?.storePauses.map(p => <p key={p.store} role="alert" className="text-sm text-red-200 bg-red-950/40 border border-red-900 rounded-lg px-3 py-2">{p.text}. {p.store} may be limiting your account, so hold off there.</p>)}
      {data?.atRisk.map(a => <p key={a.group + a.title} role="alert" className="text-sm text-amber-200 bg-amber-950/40 border border-amber-900 rounded-lg px-3 py-2"><span className="font-medium">{a.title}:</span> {a.text}</p>)}

      {data && data.rows.length > 0 && <ol className="space-y-3">{data.rows.map((r, i) => <Row key={r.key} r={r} n={i + 1} />)}</ol>}
      {data && data.more > 0 && <p className="text-sm text-gray-400">{data.more} more would earn less than these.</p>}

      {data && (
        <div className="text-xs text-gray-500 space-y-1">
          <p>Check each store’s own limit before you order. Profit leaves out shipping{data.taxUnknown.length ? `, and sales tax at ${data.taxUnknown.join(', ')}, where you have too few orders to tell` : ''}.</p>
          {data.household.length > 0 && <p>Store limits are shared with {data.household.join(' and ')}. Agree on who buys.</p>}
          {down.map(g => <p key={g.group}>{g.text}.</p>)}
        </div>
      )}

      {data && blocked.length > 0 && (
        <details className="bg-gray-900 border border-gray-800 rounded-xl px-4">
          <summary className="cursor-pointer py-3 text-sm font-medium text-gray-200">Can’t buy now ({blocked.length})</summary>
          <ul className="divide-y divide-gray-800 border-t border-gray-800">
            {(allBlocked ? blocked : blocked.slice(0, BLOCKED_SHOWN)).map(b => <Blocked key={b.key} b={b} onMine={mine} />)}
          </ul>
          {!allBlocked && blocked.length > BLOCKED_SHOWN && <button onClick={() => setAllBlocked(true)} className="py-3 text-sm text-blue-400 hover:text-blue-300">Show all {blocked.length}</button>}
        </details>
      )}

      <BuySettings onSaved={() => load()} />
    </main>
  );
}
