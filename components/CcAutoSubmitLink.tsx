'use client';

import { useEffect, useState } from 'react';

// The submit started, so cards may have gone through.
const UNSURE = ['submit_unclear', 'submit_rejected', 'partial_submit', 'stuck'];
type Plan = { id: number; reservationId: number; status: string; reason: string | null; rate: number | null; cards: number };
type Pending = { id: number; status: string; quantity: number; details?: { rate: number | null } };

const pct = (r: number | null | undefined) => (r == null ? null : `${(r * 100).toFixed(2).replace(/\.?0+$/, '')}%`);

// Order page: link this brand's unsubmitted cards to a PENDING CardCenter reservation. They are submitted once, with their
// pictures, when it is approved at the same rate (lib/ccAutoSubmitRun.ts). Needs the setting on the Pending page.
type Loaded = { enabled: boolean; plans: Plan[]; pending: Pending[] };

async function fetchState(orderId: number, merchant: string, value: number): Promise<Loaded> {
  const a = await fetch(`/api/cardcenter/auto-submit?orderId=${orderId}`).then(r => r.json()) as { enabled?: boolean; plans?: Plan[] };
  const plans = a.plans ?? [];
  if (!a.enabled) return { enabled: false, plans, pending: [] };
  const p = await fetch(`/api/cardcenter/reservations?pending=1&brand=${encodeURIComponent(merchant)}&value=${value}`).then(r => r.json()) as { reservations?: Pending[] };
  return { enabled: true, plans, pending: p.reservations ?? [] };
}

export default function CcAutoSubmitLink({ orderId, merchant, value, cardIds }: { orderId: number; merchant: string; value: number; cardIds: number[] }) {
  const [{ enabled, plans, pending }, setLoaded] = useState<Loaded>({ enabled: false, plans: [], pending: [] });
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState('');

  const loadFailed = 'Could not load automatic submit';
  const load = () => fetchState(orderId, merchant, value).then(setLoaded, () => setErr(loadFailed));
  // State is set in the .then callbacks, not synchronously in the effect (react-hooks/set-state-in-effect).
  useEffect(() => { fetchState(orderId, merchant, value).then(setLoaded, () => setErr(loadFailed)); }, [orderId, merchant, value]);

  async function link(reservationId: number) {
    setBusy(reservationId); setErr('');
    try {
      const res = await fetch('/api/cardcenter/auto-submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reservationId, cardIds }) });
      const d = await res.json() as { error?: string };
      if (!res.ok) setErr(`Not linked: ${d.error ?? res.status}`);
      await load();
    } catch { setErr('Not linked: network error'); } finally { setBusy(null); }
  }
  async function cancel(id: number) {
    setBusy(id); setErr('');
    try {
      const res = await fetch(`/api/cardcenter/auto-submit?id=${id}`, { method: 'DELETE' });
      if (!res.ok) setErr('Could not cancel (it may already be submitting)');
      await load();
    } catch { setErr('Could not cancel: network error'); } finally { setBusy(null); }
  }

  if (!enabled && plans.length === 0) return null;
  const free = pending.filter(r => !plans.some(p => p.reservationId === r.id));
  return (
    <div className="space-y-1.5">
      <p className="text-xs text-gray-500 uppercase tracking-wide">Submit when approved</p>
      {plans.map(p => (
        <div key={p.id} className="flex items-center justify-between gap-2 text-xs bg-blue-950/30 border border-blue-900/50 rounded px-2 py-1.5">
          <span className="text-gray-300">
            {p.status === 'held'
              ? `Reservation ${p.reservationId} was held (${p.reason ?? 'unknown'}). ${UNSURE.includes(p.reason ?? '') ? 'Check CardCenter: some cards may have been submitted.' : 'Nothing was submitted by it.'}`
              : p.status === 'submitting'
                ? `Reservation ${p.reservationId} is submitting ${p.cards} cards.`
                : `${p.cards} cards will be submitted when reservation ${p.reservationId} is approved at ${pct(p.rate) ?? '?'}`}
          </span>
          {(p.status === 'waiting' || p.status === 'held') && (
            <button type="button" disabled={busy === p.id} onClick={() => void cancel(p.id)} className="text-gray-400 hover:text-white border border-gray-700 rounded px-2 py-0.5 disabled:opacity-40">Cancel</button>
          )}
        </div>
      ))}
      {free.map(r => (
        <div key={r.id} className="flex items-center justify-between gap-2 text-xs bg-gray-800/60 border border-gray-700 rounded px-2 py-1.5">
          <span className="text-gray-300">Reservation {r.id} · {r.status} · {r.quantity} × {pct(r.details?.rate) ?? 'no readable rate'}</span>
          <button type="button" disabled={busy === r.id || r.details?.rate == null} onClick={() => void link(r.id)}
            className="bg-blue-700 hover:bg-blue-600 disabled:opacity-40 text-white rounded px-2 py-0.5">
            Submit these {cardIds.length} cards when approved
          </button>
        </div>
      ))}
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );
}
