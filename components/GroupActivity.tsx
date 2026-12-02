'use client';

import { useState } from 'react';
import { groupActionLabel, groupActionDetailLines } from '@/lib/groupActionLabels';

type Row = {
  id: number;
  at: string;
  group: string;
  action: string;
  source: string;
  result: string;
  status: number | null;
  summary: string;
  detail: string | null;
};

// Collapsible log of what the app sent to a buying group's API for this order. Loads when first opened.
export default function GroupActivity({ orderId }: { orderId: number }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    if (rows) return;
    try {
      const res = await fetch(`/api/orders/${orderId}/group-actions`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setRows(await res.json() as Row[]);
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <details className="border-t border-gray-800 pt-6" onToggle={e => { if ((e.currentTarget as HTMLDetailsElement).open) void load(); }}>
      <summary className="text-lg font-semibold text-white cursor-pointer select-none">Group activity</summary>
      <div className="mt-3 space-y-2">
        {error && <div className="text-xs text-red-400">Could not load: {error}</div>}
        {!error && rows === null && <div className="text-xs text-gray-500">Loading…</div>}
        {rows !== null && rows.length === 0 && (
          <div className="text-sm text-gray-500">Nothing sent to a group for this order yet.</div>
        )}
        {rows?.map(r => {
          const lines = groupActionDetailLines(r.detail);
          const failed = r.result === 'error';
          return (
            <div key={r.id} className="text-sm border-b border-gray-900 pb-2">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="text-xs text-gray-500">{new Date(r.at).toLocaleString()}</span>
                <span className="text-xs text-gray-400">{r.group}</span>
                <span className="text-white">{groupActionLabel(r.action)}</span>
                <span className="text-gray-400">{r.summary}</span>
                <span className="text-xs text-gray-600">{r.source}</span>
                <span className={failed ? 'text-xs text-red-400' : r.result === 'skipped' ? 'text-xs text-yellow-400' : 'text-xs text-green-400'}>
                  {failed ? `error${r.status ? ` ${r.status}` : ''}` : r.result}
                </span>
              </div>
              {lines.length > 0 && (
                <details className="mt-1">
                  <summary className="text-xs text-gray-500 cursor-pointer select-none">Sent values</summary>
                  <div className="mt-1 text-xs text-gray-400 font-mono break-all">
                    {lines.map(l => <div key={l}>{l}</div>)}
                  </div>
                </details>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}
