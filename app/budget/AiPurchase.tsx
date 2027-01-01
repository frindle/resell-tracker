'use client';

import { useEffect, useRef, useState } from 'react';
import { api, money } from '@/app/books/ui';
import DarkbloomCostForm from '@/app/books/bank/DarkbloomCostForm';
import { BLOOM_CATEGORIES } from '@/lib/darkbloomPurchase';
import type { BooksAsk } from '@/lib/budget/types';
import { PRIMARY, QUIET, type Tools } from './look';

/** After a charge is put in AI purchases: what Books needs to record it too. With an order behind the charge the order carries the receipt, so only its category is asked. */
export default function AiPurchase({ ask, done, onClose }: { ask: BooksAsk; done: Tools['done']; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [category, setCategory] = useState<string>('supplies');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { ref.current?.showModal(); }, []);

  const row = `/api/books/bank/transactions/${ask.txnId}`;
  const undoRow = async () => {
    const r = await api(row, 'PATCH', { action: 'reset' });
    if (!r.ok) return r.data.error ?? 'Could not undo. Try again.';
    const p = ask.personal ? await api('/api/books/bank/transactions/personal', 'POST', { txnIds: [ask.txnId] }) : r;
    return p.ok ? null : p.data.error ?? 'Could not undo. Try again.';
  };
  async function markOrder() {
    setBusy(true); setErr('');
    const r = await api<{ marked: number }>('/api/orders/darkbloom', 'POST', { ids: [ask.orderId], action: 'mark', category });
    setBusy(false);
    if (!r.ok || !r.data.marked) return setErr(r.data.error ?? 'This order belongs to a buyer, so it cannot be an AI purchase.');
    done('Recorded in Books as an AI purchase.', async () => {
      const u = await api('/api/orders/darkbloom', 'POST', { ids: [ask.orderId], action: 'unmark' });
      return u.ok ? null : u.data.error ?? 'Could not undo. Try again.';
    });
    onClose();
  }

  return (
    <dialog ref={ref} aria-label="Record this AI purchase in Books" onClose={onClose}
      className="fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border border-gray-700 bg-gray-900 p-0 text-gray-100 shadow-2xl backdrop:bg-black/50 sm:inset-0 sm:m-auto sm:h-fit sm:w-[32rem] sm:rounded-xl">
      <div className="space-y-4 p-4">
        <div>
          <h2 className="text-base font-medium text-white">Record it in Books too</h2>
          <p className="text-sm text-gray-400">The budget already has this {money(Math.abs(ask.amountCents))} charge in AI purchases. Books also needs {ask.orderId ? 'to know what kind of cost it is' : 'its receipt'}.</p>
        </div>
        {ask.orderId ? (
          <form className="space-y-4" onSubmit={e => { e.preventDefault(); markOrder(); }}>
            <label className="block text-sm text-gray-300">Kind of cost
              <select value={category} onChange={e => setCategory(e.target.value)} className="input mt-1 min-h-11">{BLOOM_CATEGORIES.map(c => <option key={c}>{c}</option>)}</select>
            </label>
            {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
            <div className="flex flex-wrap gap-3">
              <button disabled={busy} className={PRIMARY}>{busy ? 'Saving...' : 'Record in Books'}</button>
              <button type="button" onClick={onClose} className={QUIET}>Only change the budget</button>
            </div>
          </form>
        ) : <DarkbloomCostForm row={{ id: ask.txnId, postedDate: ask.postedDate, amountCents: ask.amountCents }} onDone={msg => { done(`${msg}.`, undoRow); onClose(); }} onCancel={onClose} />}
      </div>
    </dialog>
  );
}
