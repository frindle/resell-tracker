'use client';
import { useEffect, useState } from 'react';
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

const sumOf = (p: BudgetPrefs) => `${SWITCHES.filter(s => p.alerts[s.key]).length} of ${SWITCHES.length} on`;

export default function AlertsPanel({ onSummary }: { onSummary: (k: string, t: string) => void }) {
  const [prefs, setPrefs] = useState<BudgetPrefs | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [err, setErr] = useState<{ key: Key; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api<BudgetPrefs>('/api/budget/prefs')
      .then(r => { if (!live) return; if (r.ok) { setPrefs(r.data); onSummary('alerts', sumOf(r.data)); } else setLoadErr(r.data.error ?? 'Could not load alerts. Reload the page to try again.'); })
      .catch(() => { if (live) setLoadErr('Could not reach the server. Try again in a moment.'); });
    return () => { live = false; };
  }, [onSummary]);

  async function toggle(key: Key, on: boolean) {
    setErr(null);
    const r = await api<BudgetPrefs>('/api/budget/prefs', 'PUT', { alerts: { [key]: on } });
    if (r.ok) { setPrefs(r.data); onSummary('alerts', sumOf(r.data)); } else setErr({ key, text: r.data.error ?? 'Could not save that change. Try again.' });
  }

  if (!prefs) return loadErr ? <p role="alert" className="text-sm text-red-400">{loadErr}</p> : <p className="text-sm text-gray-400">Loading...</p>;
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">Quiet by default: at most one message a day, between 9 am and 9 pm, and only when something new happened.</p>
      <ul className="divide-y divide-gray-800">
        {SWITCHES.map(s => (
          <li key={s.key}>
            <label className="flex min-h-11 items-start gap-3 py-2 cursor-pointer">
              <input type="checkbox" role="switch" className="mt-1 h-4 w-4 focus-visible:outline-2 outline-blue-400" checked={prefs.alerts[s.key]} onChange={e => toggle(s.key, e.target.checked)} />
              <span><span className="block text-sm text-gray-100">{s.label}</span><span className="block text-xs text-gray-400">{s.note}</span></span>
            </label>
            {err?.key === s.key && <p role="alert" className="pb-2 text-sm text-red-300">{err.text}</p>}
          </li>
        ))}
      </ul>
      <p className="text-xs text-gray-400">Alerts never contain store names or amounts, because they travel through Pushover.</p>
    </div>
  );
}
