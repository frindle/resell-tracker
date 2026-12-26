'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AlertHealth } from '@/lib/alertHealth';
import type { ChannelHealth, ChannelName } from '@/lib/alertHealthCore';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

function State({ c }: { c: ChannelHealth }) {
  const [text, tone] = c.setup !== 'ready' ? [c.setup === 'off' ? 'Not configured' : 'Configured wrong', 'text-red-300 border-red-800 bg-red-950/60']
    : c.working === false ? ['Not working', 'text-red-300 border-red-800 bg-red-950/60']
    : c.working ? ['Working', 'text-green-300 border-green-800 bg-green-950/50'] : ['Configured, not tried yet', 'text-amber-300 border-amber-800 bg-amber-950/50'];
  return <span className={`rounded border px-2 py-0.5 text-xs ${tone}`}>{text}</span>;
}

/** Settings: one line per alert channel and per check, with a test button. */
export default function AlertHealthPanel() {
  const [health, setHealth] = useState<AlertHealth | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<ChannelName | null>(null);
  const [result, setResult] = useState<{ channel: ChannelName; ok: boolean; text: string } | null>(null);
  const load = useCallback(() => fetch('/api/alerts/health').then(r => (r.ok ? r.json() : Promise.reject())).then((h: AlertHealth) => { setHealth(h); setFailed(false); }).catch(() => setFailed(true)), []);
  useEffect(() => {
    load();
    window.addEventListener('alert-health', load);
    return () => window.removeEventListener('alert-health', load);
  }, [load]);

  async function test(channel: ChannelName) {
    setBusy(channel); setResult(null);
    try {
      const res = await fetch('/api/alerts/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel }) });
      const j = await res.json() as { ok?: boolean; error?: string | null };
      const sent = channel === 'pushover' ? 'Sent. Check your phone.' : 'Accepted. It is in the next daily email.';
      setResult({ channel, ok: !!j.ok, text: j.ok ? sent : `Not sent: ${j.error ?? res.status}` });
      window.dispatchEvent(new Event('alert-health'));
    } catch (e) { setResult({ channel, ok: false, text: `Not sent: ${String(e)}` }); }
    setBusy(null);
  }

  return (
    <section id="alerts" className="scroll-mt-20 rounded-lg border border-gray-800 p-6 space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Alert health</h2>
        <p className="text-gray-400 text-sm mt-1">Whether alerts about missing money can reach you. If one channel fails, the other carries the news.</p>
      </div>
      {failed && <p className="text-red-400 text-sm">Could not load the alert health. Reload the page.</p>}
      {!health && !failed && <p className="text-gray-500 text-sm">Loading…</p>}
      {health?.channels.map(c => (
        <div key={c.channel} className="rounded-md border border-gray-800 p-4 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-medium">{c.label}</h3>
            <State c={c} />
            <button onClick={() => test(c.channel)} disabled={busy != null || c.setup !== 'ready'}
              className="ml-auto bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors disabled:opacity-40">
              {busy === c.channel ? 'Sending…' : 'Send test alert'}
            </button>
          </div>
          <p className="text-sm text-gray-400">Last success: {when(c.lastSuccessAt)} · Last failure: {when(c.lastFailureAt)}</p>
          {c.fix && <p className="text-sm text-red-300 break-words">{c.fix}</p>}
          {result?.channel === c.channel && <p role="status" className={`text-sm break-words ${result.ok ? 'text-green-400' : 'text-red-400'}`}>{result.text}</p>}
        </div>
      ))}
      {health && (
        <ul className="text-sm text-gray-400 space-y-1">
          {health.checks.map(k => (
            <li key={k.name} className={k.stale ? 'text-red-300' : ''}>
              {k.label}: last finished {when(k.lastOkAt)}{k.stale ? ', which is too long ago' : ''}{k.lastError ? `. Last problem: ${k.lastError}` : ''}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
