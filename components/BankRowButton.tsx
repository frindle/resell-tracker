'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/** One step on a bank row (link it to the order, or undo its link), the same one the Bank page makes. */
export default function BankRowButton({ txnId, body, label, confirmText, name }: { txnId: number; body: { action: 'link'; orderId: number } | { action: 'reset' }; label: string; confirmText?: string; name: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async () => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setError('');
    try {
      const r = await fetch(`/api/books/bank/transactions/${txnId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.ok) router.refresh();
      else setError((await r.json().catch(() => null))?.error ?? 'Could not save that. Try again.');
    } catch { setError('Could not reach the tracker. Try again.'); }
    setBusy(false);
  };
  return (
    <>
      <button type="button" onClick={run} disabled={busy} aria-label={`${label}: ${name}`} className="text-blue-400 hover:underline disabled:opacity-50">{busy ? 'Saving…' : label}</button>
      {error && <span role="alert" className="basis-full text-red-400">{error}</span>}
    </>
  );
}
