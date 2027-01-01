'use client';

import { useCallback, useState } from 'react';
import { api } from '@/app/books/ui';
import type { StatusPayload, ViewProps } from '@/lib/budget/types';
import FeedPanel, { syncWhen } from './FeedPanel';
import CategoriesPanel from './CategoriesPanel';
import RulesPanel from './RulesPanel';
import ImportPanel from './ImportPanel';
import AccountsPanel from './AccountsPanel';
import AlertsPanel from './AlertsPanel';
import StartPanel from './StartPanel';

export default function SetupView({ status, bump, onChange }: ViewProps & { status: StatusPayload; onChange: () => void }) {
  const [msg, setMsg] = useState('');
  const [bad, setBad] = useState(false);
  const [sum, setSum] = useState<Record<string, string>>({});
  const onSummary = useCallback((k: string, t: string) => setSum(s => (s[k] === t ? s : { ...s, [k]: t })), []);

  async function reset() {
    if (!confirm('Deletes categories, limits, rules, bills and goals. Your bank rows and books are not touched.')) return;
    const r = await api('/api/budget/reset', 'POST', { confirm: 'delete' });
    setBad(!r.ok);
    setMsg(r.ok ? 'Budget data deleted.' : r.data.error ?? 'Could not delete your budget data. Try again.');
    bump();
  }

  const section = (title: string, line: string | undefined, open: boolean, body: React.ReactNode) => (
    <details open={open} className="group border-t border-gray-800 pt-2 first:border-t-0 first:pt-0">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-3 rounded-md hover:bg-gray-900 focus-visible:outline-2 focus-visible:outline-blue-400 [&::-webkit-details-marker]:hidden">
        <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0 fill-none stroke-gray-400 stroke-2 group-open:rotate-90 motion-safe:transition-transform"><path d="M4 2l4 4-4 4" /></svg>
        <h2 className="shrink-0 text-base font-medium text-white">{title}</h2>
        <span className="ml-auto min-w-0 text-right text-sm text-gray-400">{line}</span>
      </summary>
      <div className="space-y-3 pb-3 pt-2">{body}</div>
    </details>
  );

  return (
    <div className="max-w-3xl space-y-2">
      {section('Bank connection', status.connected ? `Connected, last sync ${status.lastSyncAt ? syncWhen(status.lastSyncAt) : 'not yet'}` : 'Not connected', !status.connected, <FeedPanel status={status} onChange={onChange} />)}
      {section('Accounts that count', sum.accounts, status.connected && status.accountCount === 0, <AccountsPanel onSummary={onSummary} />)}
      {section('First day', sum.start, false, <StartPanel onSummary={onSummary} bump={bump} />)}
      {section('Import', 'Optional, from a file', false, <ImportPanel />)}
      {section('Categories', sum.categories, !status.seeded, <CategoriesPanel onSummary={onSummary} />)}
      {section('Store rules', sum.rules, false, <RulesPanel onSummary={onSummary} />)}
      {section('Alerts', sum.alerts, false, <AlertsPanel onSummary={onSummary} />)}
      {section('Delete all budget data', undefined, false, (
        <div className="space-y-2">
          <p className="text-sm text-gray-400">Starts the budget over. Your bank rows and books are not touched.</p>
          <button onClick={reset} className="min-h-11 rounded-md border border-red-900 px-3 text-sm text-red-400 hover:text-red-300 focus-visible:outline-2 focus-visible:outline-blue-400">Delete all budget data</button>
          {msg && <p role={bad ? 'alert' : 'status'} className={`text-sm ${bad ? 'text-red-400' : 'text-gray-300'}`}>{msg}</p>}
        </div>
      ))}
    </div>
  );
}
