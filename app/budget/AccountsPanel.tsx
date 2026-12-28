'use client';

import { useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import type { AccountRow } from '@/lib/budget/types';

const sumOf = (l: AccountRow[]) => `${l.filter(a => !a.skip).length} of ${l.length} count in your budget`;

export default function AccountsPanel({ onSummary }: { onSummary: (k: string, t: string) => void }) {
  const [accounts, setAccounts] = useState<AccountRow[] | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [err, setErr] = useState<{ id: AccountRow['id']; text: string } | null>(null);

  useEffect(() => {
    let live = true;
    api<{ accounts: AccountRow[] }>('/api/budget/accounts')
      .then(r => { if (!live) return; if (r.ok) { setAccounts(r.data.accounts); onSummary('accounts', r.data.accounts.length ? sumOf(r.data.accounts) : 'None yet'); } else setLoadErr(r.data.error ?? 'Could not load your accounts. Reload the page to try again.'); })
      .catch(() => { if (live) setLoadErr('Could not reach the server. Try again in a moment.'); });
    return () => { live = false; };
  }, [onSummary]);

  const patch = async (a: AccountRow, p: { skip?: boolean; flip?: boolean }) => {
    const r = await api<AccountRow>('/api/budget/accounts', 'PATCH', { accountId: a.id, ...p });
    if (!r.ok) { setErr({ id: a.id, text: r.data.error ?? 'That did not work. Try again.' }); return; }
    setErr(null);
    const next = (accounts ?? []).map(x => (x.id === a.id ? r.data : x));
    setAccounts(next); onSummary('accounts', sumOf(next));
  };

  if (!accounts) return loadErr ? <p role="alert" className="text-sm text-red-400">{loadErr}</p> : <p className="text-sm text-gray-400">Loading...</p>;
  return (
    <div className="space-y-3">
      {accounts.length === 0 && <p className="text-sm text-gray-300">No accounts yet. Connect your bank first.</p>}
      <ul className="divide-y divide-gray-800">
        {accounts.map(a => (
          <li key={a.id} className="space-y-1 py-2">
            <div className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate text-gray-100">{a.name}</span><span className="text-sm tabular-nums text-gray-300">{money(a.balanceCents)}</span></div>
            <div className="flex flex-wrap gap-x-4">
              <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300"><input type="checkbox" className="size-4" checked={!a.skip} disabled={a.hidden} onChange={e => patch(a, { skip: !e.target.checked })} />Count in budget{a.hidden && ' (hidden in books)'}</label>
              {a.kind === 'credit' && <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300"><input type="checkbox" className="size-4" checked={a.flip} onChange={e => patch(a, { flip: e.target.checked })} />Bank shows what I owe as a positive number</label>}
            </div>
            {err?.id === a.id && <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300"><span>{err.text}</span><button className="min-h-11 px-2 underline" onClick={() => setErr(null)}>Dismiss</button></div>}
            {a.suspectSign && <p className="text-xs text-amber-400">This card has money in it. If that is what you owe, turn on the sign switch above.</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}
