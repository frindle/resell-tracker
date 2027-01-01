'use client';

import { useEffect, useRef, useState } from 'react';
import { api, money } from '@/app/books/ui';
import { addCadence, billKey } from '@/lib/budget/recurring';
import { isBroadKey } from '@/lib/budget/storeKey';
import type { Bill, BillsPayload, Cadence, TxnListRow } from '@/lib/budget/types';
import { SplitForm } from './CategoryPicker';
import { CAD, LINK, PRIMARY, QUIET, shortDay, toCents, type Tools } from './look';

const CHECK = 'mt-0.5 size-5 accent-blue-500';
const typed = (c: number | null) => c == null ? '' : (c / 100).toFixed(2);

/** Store name, date, note, half and reviewed of one charge. They change the budget only, never the bank's row. */
export default function ChargeEditor({ row, today, tools, onSaved, onClose }: { row: TxnListRow; today: string; tools: Tools; onSaved: () => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(row.desc);
  const [date, setDate] = useState(row.date);
  const [note, setNote] = useState(row.note ?? '');
  const [half, setHalf] = useState(row.half);
  const [halfStore, setHalfStore] = useState(row.halfStore);
  const [shared, setShared] = useState(typed(row.sharedCents));
  const [covered, setCovered] = useState(typed(row.coveredCents));
  const [reviewed, setReviewed] = useState(row.reviewed);
  const [hidden, setHidden] = useState(row.hidden);
  const [bill, setBill] = useState<Bill | null>();   // undefined until the bills are read
  const [repeats, setRepeats] = useState<Cadence | ''>('');
  const [splitting, setSplitting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); }, []);
  // Business charges are not bills of yours, and an uncounted one would put money in the outlook that the budget leaves out.
  const canRepeat = !row.inBooks && !row.open && !row.hidden && row.countedCents !== 0 && row.parts.some(p => tools.cats.find(c => c.id === p.categoryId)?.kind !== 'excluded');
  useEffect(() => {
    if (!canRepeat) return;
    let gone = false;
    // The tracker is away for under a minute when it updates itself: keep trying while the window is open.
    const read = (): Promise<void> => api<BillsPayload>('/api/budget/bills').then(r => {
      if (gone) return;
      if (!r.ok) { setErr('Could not read your bills yet, so Repeats is off. Trying again.'); setTimeout(() => { if (!gone) read(); }, 4000); return; }
      setErr('');
      const keys = [billKey(row.key, row.countedCents), `${row.key}|${row.countedCents < 0 ? 'out' : 'in'}`];
      const b = r.data.bills.find(x => x.status === 'confirmed' && keys.includes(x.key)) ?? null;
      setBill(b); setRepeats(b?.cadence ?? '');
    });
    read();
    return () => { gone = true; };
  }, [canRepeat, row.key, row.countedCents]);

  const all = Math.abs(row.amountCents), sharedCents = toCents(shared), coveredCents = toCents(covered);
  const left = sharedCents === undefined || coveredCents === undefined ? -1 : Math.min(sharedCents ?? all, all) - (coveredCents ?? 0);

  async function save() {
    if (half && left < 0) return setErr('Check the shared amounts. What was paid back cannot be more than the shared part.');
    setBusy(true);
    const store = half && halfStore;
    const r = await api('/api/budget/txns', 'PATCH', {
      txnIds: [row.txnId], reviewed, hidden, name, note, date: date || null,
      ...(half ? { shared: sharedCents, covered: coveredCents } : {}),
      ...(half !== row.half || store !== row.halfStore ? { half, halfStore: store } : {}),
    });
    if (!r.ok) { setBusy(false); return setErr(r.data.error ?? 'Could not save. Try again.'); }
    if (bill !== undefined && repeats !== (bill?.cadence ?? '')) {
      const counted = half ? Math.sign(row.amountCents) * (all - Math.floor(left / 2)) : row.half ? row.amountCents : row.countedCents;
      const b = await api('/api/budget/bills', 'PATCH', repeats
        ? { key: bill?.key ?? billKey(row.key, counted), action: 'confirm', label: (name.trim() || row.bankDesc).slice(0, 60), cadence: repeats, nextDate: addCadence(date, repeats), categoryId: row.parts.length === 1 ? row.parts[0].categoryId : null }
        : { key: bill!.key, action: 'dismiss' });
      if (!b.ok) { setBusy(false); return setErr(`The charge is saved, but not whether it repeats. ${b.data.error ?? 'Try again.'}`); }
    }
    setBusy(false);
    onSaved(); onClose();
  }

  return (
    <dialog ref={ref} aria-label={row.desc} onClose={onClose} onClick={e => { if (e.target === ref.current) ref.current?.close(); }}
      className="fixed inset-x-0 bottom-0 top-auto m-0 max-h-[85dvh] w-full max-w-none overflow-y-auto rounded-t-2xl border border-gray-700 bg-gray-900 p-0 text-gray-100 shadow-2xl backdrop:bg-black/50 sm:inset-0 sm:m-auto sm:h-fit sm:w-[28rem] sm:rounded-xl">
      {splitting ? <SplitForm txnId={row.txnId} cents={row.countedCents} date={row.date} parts={row.parts} tools={tools} onDone={onClose} onBack={() => setSplitting(false)} /> : (
        <form className="space-y-4 p-4" onSubmit={e => { e.preventDefault(); save(); }}>
          <div>
            <h2 className="break-words text-base font-medium text-white">{row.desc}</h2>
            <p className="text-sm text-gray-400">{money(Math.abs(row.amountCents))}, {row.accountName}</p>
            {row.items && <p className="mt-2 text-sm text-gray-200">{row.items}</p>}
          </div>
          <label className="block text-sm text-gray-300">Store
            <input maxLength={100} value={name} onChange={e => setName(e.target.value)} className="input mt-1 min-h-11" />
            {name.trim() !== row.bankDesc && <span className="mt-1 block text-gray-400">The bank says {row.bankDesc}. <button type="button" onClick={() => setName(row.bankDesc)} className={LINK}>Use that</button></span>}
          </label>
          <label className="block text-sm text-gray-300">Date
            <input type="date" required value={date} onChange={e => setDate(e.target.value)} className="input mt-1 min-h-11" />
            {date !== row.bankDate && <span className="mt-1 block text-gray-400">The bank says {shortDay(row.bankDate, today)}. <button type="button" onClick={() => setDate(row.bankDate)} className={LINK}>Use that</button></span>}
          </label>
          <label className="block text-sm text-gray-300">Note
            <textarea rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} className="input mt-1" />
          </label>
          {canRepeat && (
            <label className="block text-sm text-gray-300">Repeats
              <select value={repeats} disabled={bill === undefined} onChange={e => setRepeats(e.target.value as Cadence | '')} className="input mt-1 min-h-11">
                <option value="">Does not repeat</option>
                {Object.entries(CAD).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
              {repeats && <span className="mt-1 block text-gray-400">Shows in Bills and in the outlook. The amount follows its charges.</span>}
            </label>
          )}
          <div className="space-y-3 text-sm">
            {!row.inBooks && <label className="flex items-start gap-3"><input type="checkbox" checked={half} onChange={e => setHalf(e.target.checked)} className={CHECK} /><span>{row.amountCents > 0 ? 'Half of this is someone else\'s.' : 'Someone else pays half.'} Only your half counts.</span></label>}
            {half && row.amountCents < 0 && (
              <div className="ml-8 space-y-2">
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-gray-300">Shared part
                    <input inputMode="decimal" value={shared} placeholder={typed(all)} onChange={e => setShared(e.target.value)} className="input mt-1 min-h-11" />
                  </label>
                  <label className="block text-gray-300">Insurance paid back
                    <input inputMode="decimal" value={covered} placeholder="0.00" onChange={e => setCovered(e.target.value)} className="input mt-1 min-h-11" />
                  </label>
                </div>
                {left >= 0 && <p className="text-gray-300">They pay {money(Math.floor(left / 2))}. This charge counts as {money(all - Math.floor(left / 2))}.</p>}
                {!!coveredCents && <p className="text-gray-400">Leave the insurance payment itself whole. It counts in full as money back.</p>}
              </div>
            )}
            {half && (
              <label className="ml-8 flex items-start gap-3"><input type="checkbox" checked={halfStore} onChange={e => setHalfStore(e.target.checked)} className={CHECK} />
                <span>Do this for every charge from this store
                  {halfStore && isBroadKey(row.key) && <span className="mt-1 block text-amber-300">This is a big store, so this halves all of its charges.</span>}
                </span>
              </label>
            )}
            {!half && row.halfStore && !row.inBooks && <p className="ml-8 text-gray-400">This turns it off for every charge from this store.</p>}
            <label className="flex items-start gap-3"><input type="checkbox" checked={reviewed} onChange={e => setReviewed(e.target.checked)} className={CHECK} /><span>Reviewed</span></label>
            <label className="flex items-start gap-3"><input type="checkbox" checked={hidden} onChange={e => setHidden(e.target.checked)} className={CHECK} /><span>Hide this charge. It counts nowhere in your budget.</span></label>
          </div>
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <button disabled={busy} className={PRIMARY}>Save</button>
            {!row.inBooks && <button type="button" onClick={() => setSplitting(true)} className={QUIET}>Split or hide part</button>}
            <button type="button" onClick={() => ref.current?.close()} className={`min-h-11 ${LINK}`}>Cancel</button>
          </div>
        </form>
      )}
    </dialog>
  );
}
