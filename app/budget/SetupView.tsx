'use client';

import { useState } from 'react';
import { api } from '@/app/books/ui';
import type { StatusPayload, ViewProps } from '@/lib/budget/types';
import FeedPanel from './FeedPanel';
import CategoriesPanel from './CategoriesPanel';
import ImportPanel from './ImportPanel';
import AccountsPanel from './AccountsPanel';
import AlertsPanel from './AlertsPanel';

export default function SetupView({ status, bump, onChange }: ViewProps & { status: StatusPayload; onChange: () => void }) {
  const [msg, setMsg] = useState('');

  async function reset() {
    if (!confirm('Deletes categories, limits, rules, bills and goals. Your bank rows and books are not touched.')) return;
    const r = await api('/api/budget/reset', 'POST', { confirm: 'delete' });
    setMsg(r.ok ? 'Budget data deleted.' : r.data.error ?? 'Delete failed.');
    bump();
  }

  const section = (title: string, body: React.ReactNode) => (
    <section className="space-y-3 border-t border-gray-800 pt-4 first:border-t-0 first:pt-0">
      <h2 className="text-base font-semibold text-white">{title}</h2>
      {body}
    </section>
  );

  return (
    <div className="space-y-4">
      {section('Bank feed', <FeedPanel status={status} onChange={onChange} />)}
      {section('Categories', <CategoriesPanel />)}
      {section('Import', <ImportPanel />)}
      {section('Accounts', <AccountsPanel />)}
      {section('Alerts', <AlertsPanel />)}
      {section('Delete all budget data', (
        <div className="space-y-2">
          <p className="text-sm text-gray-400">Starts the budget over. Your bank rows and books are not touched.</p>
          <button onClick={reset} className="min-h-11 rounded-md border border-red-900 px-3 text-sm text-red-400 hover:text-red-300 focus-visible:outline-2 focus-visible:outline-blue-400">Delete all budget data</button>
          {msg && <p role="status" className="text-sm text-gray-300">{msg}</p>}
        </div>
      ))}
    </div>
  );
}
