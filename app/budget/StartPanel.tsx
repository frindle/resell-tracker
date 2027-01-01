'use client';

import { useEffect, useState } from 'react';
import { api } from '@/app/books/ui';
import type { BudgetPrefs } from '@/lib/budget/types';
import { LINK, PRIMARY } from './look';

/** The first day the budget counts. Older charges stay with the bank rows, out of every budget page. */
export default function StartPanel({ onSummary, bump }: { onSummary: (k: string, t: string) => void; bump: () => void }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [day, setDay] = useState('');
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const take = (p: BudgetPrefs) => { setSaved(p.start); setDay(p.start ?? ''); onSummary('start', p.start ?? 'Every charge counts'); };

  useEffect(() => {
    let live = true;
    api<BudgetPrefs>('/api/budget/prefs').then(r => { if (!live) return; if (r.ok) take(r.data); else setMsg({ bad: true, text: r.data.error ?? 'Could not load the start date. Reload the page to try again.' }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  async function save(start: string | null) {
    const r = await api<BudgetPrefs>('/api/budget/prefs', 'PUT', { start });
    if (!r.ok) return setMsg({ bad: true, text: r.data.error ?? 'Could not save. Try again.' });
    take(r.data); setMsg({ bad: false, text: 'Saved.' }); bump();
  }

  return (
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (day) save(day); }}>
      <p className="text-sm text-gray-400">Charges before this day are left out of the budget. They are not deleted: Books still use them, and they still help find your monthly bills.</p>
      <div className="flex flex-wrap items-center gap-3">
        <input type="date" aria-label="First day of the budget" required value={day} onChange={e => setDay(e.target.value)} className="input min-h-11 w-44!" />
        <button className={PRIMARY}>Save</button>
        {saved && <button type="button" onClick={() => save(null)} className={`min-h-11 ${LINK}`}>Count every charge</button>}
      </div>
      {msg && <p role={msg.bad ? 'alert' : 'status'} className={`text-sm ${msg.bad ? 'text-red-400' : 'text-gray-300'}`}>{msg.text}</p>}
    </form>
  );
}
