'use client';

import { useEffect, useState } from 'react';

type Claim = { paymentId: string; amountCents: number; paidDate: string; status: string; orderId: number | null; candidates: number[] };

// One shared fetch for every row on a page; a confirm drops it so the next read is fresh.
let cache: Promise<Claim[]> | null = null;
const load = () => (cache ??= fetch('/api/buyinggroup/claims').then(r => (r.ok ? r.json() : { claims: [] })).then(d => d.claims as Claim[]).catch(() => []));

const reload = () => { cache = null; return load(); };

const money = (c: number) => `$${(c / 100).toFixed(2)}`;

/** "Claim paid $X (date)" for a matched claim payment; a "Link claim payment" confirm button for a suggested one. */
export default function BgClaimNote({ orderId }: { orderId: number }) {
  const [claims, setClaims] = useState<Claim[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { let live = true; load().then(c => { if (live) setClaims(c); }); return () => { live = false; }; }, []);
  if (!claims) return null;
  const matched = claims.find(c => c.status === 'matched' && c.orderId === orderId);
  if (matched) return <span className="text-xs text-green-300" title="BuyingGroup paid a claim for this order">Claim paid {money(matched.amountCents)} ({matched.paidDate})</span>;
  const offers = claims.filter(c => c.status !== 'matched' && (c.orderId === orderId || c.candidates.includes(orderId)));
  if (offers.length === 0) return null;
  async function confirm(paymentId: string) {
    setBusy(true); setErr('');
    const r = await fetch('/api/buyinggroup/claims/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paymentId, orderId }) });
    if (!r.ok) { setErr((await r.json().catch(() => ({}))).error ?? 'failed'); setBusy(false); return; }
    setClaims(await reload());
    setBusy(false);
  }
  return (
    <span className="inline-flex flex-col gap-0.5">
      {offers.map(c => (
        <button key={c.paymentId} disabled={busy} onClick={e => { e.stopPropagation(); void confirm(c.paymentId); }}
          className="px-2 py-0.5 rounded text-xs bg-blue-900/50 text-blue-300 hover:bg-blue-800/60 disabled:opacity-50 whitespace-nowrap"
          title={c.status === 'suggested' ? 'Same amount as this order, paid after it was flagged' : 'Several orders fit this payment; link it only if it is this one'}>
          Link claim payment {money(c.amountCents)} ({c.paidDate}){c.status === 'suggested' ? '' : ' ?'}
        </button>
      ))}
      {err && <span className="text-xs text-red-400">{err}</span>}
    </span>
  );
}
