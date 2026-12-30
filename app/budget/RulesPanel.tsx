'use client';

import { useEffect, useState } from 'react';
import { api, nice } from '@/app/books/ui';
import { plural, QUIET } from './look';

type Rule = { id: number; key: string; category: string };

export default function RulesPanel({ onSummary }: { onSummary: (key: string, text: string) => void }) {
  const [rules, setRules] = useState<Rule[] | null>(null);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let live = true;
    api<{ rules: Rule[] }>('/api/budget/rules').then(r => {
      if (!live) return;
      if (!r.ok) { setErr(r.data.error ?? 'Could not load the store rules.'); return; }
      setRules(r.data.rules);
      onSummary('rules', r.data.rules.length ? plural(r.data.rules.length, 'store') : 'None');
    });
    return () => { live = false; };
  }, [tick, onSummary]);

  async function remove(id: number) {
    setBusy(true); setErr('');
    const r = await api(`/api/budget/rules/${id}`, 'DELETE');
    setBusy(false);
    if (!r.ok) setErr(r.data.error ?? 'Could not remove that rule. Try again.');
    setTick(t => t + 1);
  }

  return (
    <>
      <p className="text-sm text-gray-400">New charges from these stores sort themselves. Removing one leaves the charges already sorted as they are.</p>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      {rules?.length === 0 && <p className="text-sm text-gray-300">No store rules.</p>}
      <ul className="divide-y divide-gray-800">
        {rules?.map(r => (
          <li key={r.id} className="flex min-h-11 items-center gap-3 py-1 text-sm">
            <span className="min-w-0 flex-1 break-words text-white">{nice(r.key)}<span className="block text-gray-400">{r.category}</span></span>
            <button onClick={() => remove(r.id)} disabled={busy} aria-label={`Remove the rule for ${nice(r.key)}`} className={QUIET}>Remove</button>
          </li>
        ))}
      </ul>
    </>
  );
}
