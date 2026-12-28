'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import type { AccountRow } from '@/lib/budget/types';

export default function AccountsPanel() {
  const [accounts, setAccounts] = useState<AccountRow[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const r = await api<{ accounts: AccountRow[] }>('/api/budget/accounts');
    if (r.ok) setAccounts(r.data.accounts); else setError(r.data.error ?? 'Could not load your accounts');
  }, []);
  useEffect(() => { load(); }, [load]);

  const patch = async (a: AccountRow, p: { skip?: boolean; flip?: boolean }) => {
    const r = await api<AccountRow>('/api/budget/accounts', 'PATCH', { accountId: a.id, ...p });
    if (r.ok) { setError(''); setAccounts(list => list?.map(x => (x.id === a.id ? r.data : x)) ?? null); } else setError(r.data.error ?? 'That did not work, try again');
  };

  if (!accounts) return <p className="text-sm text-gray-400">{error || 'Loading...'}</p>;
  return (
    <section className="space-y-3">
      <h2 className="text-base text-gray-100">Accounts that count</h2>
      {error && <div role="alert" className="flex items-start justify-between gap-3 rounded-md border border-red-800 bg-red-950/40 p-3 text-sm text-red-300"><span>{error}</span><button className="min-h-11 px-2 underline" onClick={() => setError('')}>Dismiss</button></div>}
      {accounts.length === 0 && <p className="text-sm text-gray-300">No accounts yet. Connect your bank first.</p>}
      <ul className="divide-y divide-gray-800">
        {accounts.map(a => (
          <li key={a.id} className="space-y-1 py-2">
            <div className="flex items-baseline justify-between gap-3"><span className="min-w-0 truncate text-gray-100">{a.name}</span><span className="text-sm tabular-nums text-gray-300">{money(a.balanceCents)}</span></div>
            <div className="flex flex-wrap gap-x-4">
              <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300"><input type="checkbox" className="size-4" checked={!a.skip} disabled={a.hidden} onChange={e => patch(a, { skip: !e.target.checked })} />Count in budget{a.hidden && ' (hidden in books)'}</label>
              {a.kind === 'credit' && <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300"><input type="checkbox" className="size-4" checked={a.flip} onChange={e => patch(a, { flip: e.target.checked })} />Bank shows what I owe as a positive number</label>}
            </div>
            {a.suspectSign && <p className="text-xs text-amber-400">This card has money in it. If that is what you owe, turn on the sign switch above.</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
