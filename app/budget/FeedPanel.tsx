'use client';

import { useState } from 'react';
import { api } from '@/app/books/ui';
import type { StatusPayload } from '@/lib/budget/types';

const BRIDGE = 'https://bridge.simplefin.org/simplefin/create';
const btn = 'min-h-11 rounded-md border border-gray-700 px-3 text-sm text-gray-300 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-50';

export function syncWhen(iso: string) {
  const d = new Date(iso), now = new Date();
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' as const }) })}, ${time}`;
}

export default function FeedPanel({ status, onChange }: { status: StatusPayload; onChange: () => void }) {
  const [token, setToken] = useState('');
  const [reconnect, setReconnect] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [bad, setBad] = useState(false);

  async function run(label: string, url: string, method: string, body?: unknown) {
    setBusy(true); setMsg(`${label}...`);
    const r = await api<{ syncError?: string; inserted?: number; updated?: number }>(url, method, body);
    setBusy(false);
    setBad(!r.ok || !!r.data.syncError);
    if (!r.ok) setMsg(r.data.error ?? `${label} did not work. Try again.`);
    else if (r.data.syncError) setMsg(`Bank connected, but the first sync failed: ${r.data.syncError}`);
    else setMsg(r.data.inserted != null ? `${label} done: ${r.data.inserted} new, ${r.data.updated ?? 0} updated.` : `${label} done.`);
    if (r.ok) { setToken(''); setReconnect(false); }
    onChange();
  }

  const tokenForm = (label: string) => (
    <form className="flex flex-col gap-2 sm:flex-row" onSubmit={e => { e.preventDefault(); if (token.trim()) run(label, '/api/budget/feed/connect', 'POST', { setupToken: token.trim() }); }}>
      <input value={token} onChange={e => setToken(e.target.value)} placeholder="Paste the Setup Token" aria-label="Setup Token" autoComplete="off" className="min-h-11 flex-1 rounded-md border border-gray-700 bg-gray-900 px-3 text-sm text-white" />
      <button disabled={busy || !token.trim()} className="min-h-11 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-500 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-50">{label}</button>
    </form>
  );

  return (
    <div className="space-y-3">
      {!status.connected ? (
        <div className="space-y-3 rounded-md border border-gray-800 bg-gray-900 p-4">
          <h3 className="text-base font-semibold text-white">Connect your bank</h3>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-300">
            <li>Open <a className="underline" href={BRIDGE} target="_blank" rel="noreferrer">SimpleFIN Bridge</a> and link your bank.</li>
            <li>Copy the Setup Token it shows you.</li>
            <li>Paste it below.</li>
          </ol>
          {tokenForm('Connect bank')}
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-gray-300">
            {status.accountCount} {status.accountCount === 1 ? 'account' : 'accounts'} found. {status.lastSyncAt ? `Last synced ${syncWhen(status.lastSyncAt)}.` : 'Not synced yet.'}
          </p>
          {status.syncError && <p role="alert" className="text-sm text-red-400">{status.syncError}</p>}
          <div className="flex flex-wrap gap-2">
            <button disabled={busy} onClick={() => run('Sync', '/api/budget/feed/sync', 'POST')} className={btn}>Sync now</button>
            <button disabled={busy} onClick={() => setReconnect(v => !v)} className={btn}>Reconnect</button>
            <button disabled={busy} onClick={() => { if (confirm('Disconnect your bank? Saved accounts and transactions stay.')) run('Disconnect', '/api/budget/feed', 'DELETE'); }} className={btn}>Disconnect</button>
          </div>
          {reconnect && <div className="space-y-2"><p className="text-xs text-gray-400">Make a new Setup Token at <a className="underline" href={BRIDGE} target="_blank" rel="noreferrer">SimpleFIN Bridge</a>, then paste it here.</p>{tokenForm('Reconnect')}</div>}
        </div>
      )}
      {status.booksOn && <p className="text-xs text-gray-400">Matching charges to your books happens on the <a className="underline" href="/books/bank">bank feed page</a>.</p>}
      {msg && <p role={bad ? 'alert' : 'status'} className={`text-sm ${bad ? 'text-red-400' : 'text-gray-300'}`}>{msg}</p>}
    </div>
  );
}
