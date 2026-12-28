'use client';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/app/books/ui';
import type { BudgetPrefs } from '@/lib/budget/types';

type Key = keyof BudgetPrefs['alerts'];
const SWITCHES: { key: Key; label: string; note: string }[] = [
  { key: 'over', label: 'A category is over its limit', note: 'Once per category per month.' },
  { key: 'near', label: 'A category is close to its limit', note: 'At 90 percent of what is available.' },
  { key: 'priceRise', label: 'A subscription price went up', note: 'Only for a bill seen again in the last two weeks.' },
  { key: 'billShort', label: 'A bill is due while cash is low', note: 'When the outlook runs out of money within two weeks.' },
  { key: 'unusual', label: 'An unusually large charge', note: 'At least $100 and three times the usual for that store.' },
];

export default function AlertsPanel() {
  const [prefs, setPrefs] = useState<BudgetPrefs | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const r = await api<BudgetPrefs>('/api/budget/prefs');
    if (r.ok) setPrefs(r.data); else setError(r.data.error ?? 'Could not load alerts');
  }, []);
  useEffect(() => { load(); }, [load]);

  async function toggle(key: Key, on: boolean) {
    setError('');
    const r = await api<BudgetPrefs>('/api/budget/prefs', 'PUT', { alerts: { [key]: on } });
    if (r.ok) setPrefs(r.data); else setError(r.data.error ?? 'Could not save');
  }

  if (!prefs) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;
  return (
    <section className="space-y-3">
      <h3 className="text-base font-semibold">Alerts</h3>
      <p className="text-xs text-gray-400">Quiet by default: at most one message a day, between 9 am and 9 pm, and only when something new happened.</p>
      {error && <div role="alert" className="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm text-red-300">{error}</div>}
      <ul className="divide-y divide-gray-800">
        {SWITCHES.map(s => (
          <li key={s.key}>
            <label className="flex min-h-11 items-start gap-3 py-2 cursor-pointer">
              <input type="checkbox" role="switch" className="mt-1 h-4 w-4 focus-visible:outline-2 outline-blue-400" checked={prefs.alerts[s.key]} onChange={e => toggle(s.key, e.target.checked)} />
              <span><span className="block text-sm text-gray-100">{s.label}</span><span className="block text-xs text-gray-400">{s.note}</span></span>
            </label>
          </li>
        ))}
      </ul>
      <p className="text-xs text-gray-400">Alerts never contain store names or amounts, because they travel through Pushover.</p>
    </section>
  );
}
