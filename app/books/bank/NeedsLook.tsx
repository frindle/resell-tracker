'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, money } from '../ui';

type Step = { method: 'PATCH' | 'POST'; url: string; body: Record<string, unknown> };
type Action = { label: string; steps: Step[]; dismiss?: boolean };
type Finding = { kind: string; code: string; severity: 'problem' | 'check' | 'info'; key: string; txnIds: number[]; orderIds: number[]; returnIds: number[]; accountIds: number[]; reason: string; actions: Action[] };
type TxnInfo = { postedDate: string; amountCents: number; description: string; status: string; account: string };
type OrderInfo = { platform: string; orderNumber: string | null; orderDate: string; item: string | null };
type Audit = { counts: { unexplained: number; problems: number; checks: number }; findings: Finding[]; txns: Record<string, TxnInfo>; orders: Record<string, OrderInfo> };

/** "Needs a look" on the Bank tab: what the bank-link audit found, problems first, each with the fixes it offers. Owner only (others see nothing). */
export default function NeedsLook({ onChanged }: { onChanged: () => void }) {
  const [a, setA] = useState<Audit | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const load = useCallback(async () => {
    const r = await api<Audit>('/api/books/bank/audit');
    if (r.ok) setA(r.data as unknown as Audit);
    else if (r.data.error !== 'owner only') setMsg(`Could not load the audit: ${r.data.error ?? 'error'}`);
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (act: Action) => {
    setBusy(true); setMsg('');
    for (const s of act.steps) {
      const r = await api<{ error?: string }>(s.url, s.method, s.body);
      if (!r.ok) { setMsg(`Failed: ${r.data.error ?? 'error'}`); break; }
    }
    await load(); onChanged(); setBusy(false);
  };

  if (!a) return msg ? <div className="text-sm text-red-400">{msg}</div> : null;
  if (a.findings.length === 0) return <div className="text-sm text-gray-500">Needs a look: nothing. Every link checks out.</div>;
  const un = a.findings.filter(f => f.kind === 'unexplained');
  const rest = a.findings.filter(f => f.kind !== 'unexplained');
  const orderName = (id: number) => { const o = a.orders[id]; return o ? `${o.platform} ${o.orderNumber ?? `#${id}`}` : `#${id}`; };

  const card = (f: Finding) => (
    <div key={f.key} className={`rounded border p-3 text-sm ${f.kind === 'unexplained' ? 'border-red-500 bg-red-950/30' : f.severity === 'problem' ? 'border-red-800' : 'border-gray-700'}`}>
      <div className="mb-1 whitespace-pre-line"><span className={`mr-2 rounded px-1.5 text-xs ${f.severity === 'problem' ? 'bg-red-800 text-red-100' : 'bg-gray-700 text-gray-200'}`}>{f.kind === 'unexplained' ? 'unexplained charge' : f.severity}</span>{f.reason}</div>
      {f.txnIds.map(id => { const t = a.txns[id]; return t && <div key={id} className="text-gray-400">{t.postedDate} · {t.account} · {t.description} · <span className="text-gray-200">{money(t.amountCents)}</span> · {t.status}</div>; })}
      {f.orderIds.length > 0 && <div className="text-gray-400">{f.orderIds.map((id, i) => <span key={id}>{i > 0 && ', '}<a href={`/orders/${id}`} className="text-blue-400 hover:underline">{orderName(id)}</a></span>)}</div>}
      <div className="mt-2 flex flex-wrap gap-2">
        {f.actions.map(act => <button key={act.label} disabled={busy} onClick={() => run(act)} className={`rounded px-2 py-0.5 text-xs ${act.dismiss ? 'border border-gray-600 text-gray-400' : 'bg-blue-700 text-white'}`}>{act.label}</button>)}
      </div>
    </div>
  );

  return (
    <div className="space-y-2">
      <button className="text-left text-sm font-medium" onClick={() => setOpen(!open)}>
        Needs a look: {a.counts.unexplained > 0 && <span className="text-red-400">{a.counts.unexplained} unexplained charge{a.counts.unexplained === 1 ? '' : 's'}, </span>}{a.counts.problems} problem{a.counts.problems === 1 ? '' : 's'}, {a.counts.checks} to check {open ? '▾' : '▸'}
      </button>
      {msg && <div className="text-sm text-red-400">{msg}</div>}
      {open && <>
        {un.length > 0 && <div className="space-y-2"><div className="text-sm font-medium text-red-300">Charged, and nothing explains it</div>{un.map(card)}</div>}
        {rest.map(card)}
      </>}
    </div>
  );
}
