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
  const [asking, setAsking] = useState<string | null>(null);
  useEffect(() => { let live = true; load().then(c => { if (live) setClaims(c); }); return () => { live = false; }; }, []);
  if (!claims) return null;
  const matched = claims.filter(c => c.status === 'matched' && c.orderId === orderId);
  async function unlink(paymentId: string) {
    setBusy(true); setErr('');
    const r = await fetch('/api/buyinggroup/claims/unlink', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paymentId }) });
    if (!r.ok) setErr((await r.json().catch(() => ({}))).error ?? 'failed');
    else setClaims(await reload());
    setAsking(null); setBusy(false);
  }
  if (matched.length) {
    const total = matched.reduce((n, c) => n + c.amountCents, 0); // equals the order's stored bgClaimPaidAmount (recomputed from these rows)
    return (
      <span className="inline-flex flex-col gap-0.5">
        <span className="text-xs text-green-300" title="BuyingGroup paid a claim for this order">
          {matched.length === 1 ? `Claim paid ${money(total)} (${matched[0].paidDate})` : `Claims paid ${money(total)} (${matched.length})`}
        </span>
        {matched.map(c => (
          <span key={c.paymentId} className="text-xs text-gray-400" onClick={e => e.stopPropagation()}>
            {money(c.amountCents)} {c.paidDate}{' '}
            {asking === c.paymentId ? (
              <>Unlink? <button disabled={busy} className="text-red-400 hover:underline disabled:opacity-50" onClick={() => void unlink(c.paymentId)}>Yes</button>{' / '}
                <button disabled={busy} className="hover:underline" onClick={() => setAsking(null)}>No</button></>
            ) : (
              <button disabled={busy} className="text-blue-300 hover:underline disabled:opacity-50" onClick={() => setAsking(c.paymentId)}>Unlink</button>
            )}
          </span>
        ))}
        {err && <span className="text-xs text-red-400">{err}</span>}
      </span>
    );
  }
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
