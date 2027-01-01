'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/app/books/ui';

type On = { books: boolean; budget: boolean };
const read = async (): Promise<On | null> => {
  const [books, budget] = await Promise.all([api<{ enabled: boolean }>('/api/books/status'), api<{ access: boolean }>('/api/budget/status')]);
  return books.ok && budget.ok ? { books: books.data.enabled, budget: budget.data.access } : null;
};
const ROWS: { key: keyof On; label: string; help: string }[] = [
  { key: 'books', label: 'Books', help: 'Business money: bank feed, costs, loans and reports. Off, Money missing stays in the top bar.' },
  { key: 'budget', label: 'Budget', help: 'Personal spending, bills and limits.' },
];

/** Which money tabs the signed-in person uses. */
export default function MoneyTabs() {
  const router = useRouter();
  const [on, setOn] = useState<On | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const show = (v: On | null) => { setOn(v); setErr(v ? '' : 'Could not load these switches. Reload the page to try again.'); };
  useEffect(() => { let live = true; read().then(v => { if (live) show(v); }); return () => { live = false; }; }, []);

  async function save(key: keyof On, enabled: boolean) {
    setBusy(true);
    const r = await api(`/api/${key}/status`, 'POST', { enabled });
    if (r.ok) { show(await read()); router.refresh(); } else setErr(r.data.error ?? 'Could not save. Try again.');
    setBusy(false);
  }

  return (
    <section className="rounded-lg border border-gray-800 p-6 space-y-3">
      <h2 className="text-lg font-semibold">Money tabs</h2>
      <p className="text-gray-400 text-sm">For your sign-in only. Turning one off hides it and stops its updates. Nothing saved is deleted, and your orders are not affected.</p>
      {on && ROWS.map(t => (
        <label key={t.key} className="flex items-start gap-3 text-sm">
          <input type="checkbox" className="mt-1" checked={on[t.key]} disabled={busy} onChange={e => save(t.key, e.target.checked)} />
          <span><span className="text-gray-200">{t.label}</span><span className="block text-gray-400">{t.help}</span></span>
        </label>
      ))}
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
    </section>
  );
}
