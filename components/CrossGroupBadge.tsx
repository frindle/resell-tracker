'use client';

import { useEffect, useState } from 'react';
import { badgeText, dismissedOnPage, flagKey, GROUP_LABEL, type CrossGroupFlag, type GroupId, type SkippedGroup } from '@/lib/crossGroup';

type Result = {
  flags: Record<string, CrossGroupFlag>;
  skipped: SkippedGroup[];
  /** Flags the user dismissed; hidden unless `showDismissed`. */
  dismissedCount: number;
  showDismissed: boolean;
  setShowDismissed: (v: boolean) => void;
  dismiss: (group: GroupId, id: string) => void;
  restore: (group: GroupId, id: string) => void;
};

/** Cross-group flags from the server index (served from its snapshot). A failure just means no badges. */
export function useCrossGroup(page: GroupId): Result {
  const [data, setData] = useState<{ flags: Record<string, CrossGroupFlag>; skipped: SkippedGroup[] }>({ flags: {}, skipped: [] });
  const [showDismissed, setShowDismissed] = useState(false);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (tries: number) => {
      fetch('/api/cross-group')
        .then(r => (r.ok ? r.json() : null))
        .then((d: { flags?: Record<string, CrossGroupFlag>; skipped?: SkippedGroup[]; pending?: boolean } | null) => {
          if (!live || !d) return;
          if (d.flags) setData({ flags: d.flags, skipped: d.skipped ?? [] });
          // The first build runs in the background: look again shortly.
          if (d.pending && tries < 12) timer = setTimeout(() => load(tries + 1), 5000);
        })
        .catch(() => {});
    };
    load(0);
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, []);

  const send = (method: 'POST' | 'DELETE', group: GroupId, id: string) => {
    const k = flagKey(group, id);
    const mark = (dismissed: boolean) =>
      setData(d => (d.flags[k] ? { ...d, flags: { ...d.flags, [k]: { ...d.flags[k], dismissed } } } : d));
    mark(method === 'POST'); // optimistic; the server stores the gap it has now
    fetch('/api/cross-group/dismiss', { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ group, id }) })
      .then(r => { if (!r.ok) throw new Error('failed'); })
      .catch(() => mark(method !== 'POST'));
  };

  return {
    flags: data.flags,
    skipped: data.skipped,
    dismissedCount: dismissedOnPage(data.flags, page),
    showDismissed,
    setShowDismissed,
    dismiss: (g, i) => send('POST', g, i),
    restore: (g, i) => send('DELETE', g, i),
  };
}

export function CrossGroupBadge({ flags, group, id, showDismissed = false, onDismiss, onRestore }: {
  flags: Record<string, CrossGroupFlag>; group: GroupId; id: string;
  showDismissed?: boolean;
  onDismiss?: (group: GroupId, id: string) => void;
  onRestore?: (group: GroupId, id: string) => void;
}) {
  const f = flags[flagKey(group, id)];
  if (!f || (f.dismissed && !showDismissed)) return null;
  return (
    <span className={`inline-flex shrink-0 max-w-full items-center rounded border whitespace-nowrap ${f.dismissed ? 'bg-gray-800/60 text-gray-400 border-gray-700' : 'bg-amber-900/40 text-amber-300 border-amber-800'}`}>
      <a
        href={f.href}
        onClick={e => e.stopPropagation()}
        title={`${GROUP_LABEL[f.group]} pays $${f.payout.toFixed(2)} for ${f.title} (matched by ${f.matchedBy})`}
        className="px-1.5 py-0.5 text-xs font-medium hover:underline"
      >
        {badgeText(f)} ↗
      </a>
      {f.dismissed ? (
        onRestore && (
          <button
            type="button"
            onClick={e => { e.stopPropagation(); onRestore(group, id); }}
            title="Show this flag again"
            className="px-1.5 py-0.5 text-xs border-l border-gray-700 hover:text-gray-200"
          >
            restore
          </button>
        )
      ) : (
        onDismiss && (
          <button
            type="button"
            aria-label="Dismiss this flag"
            onClick={e => { e.stopPropagation(); onDismiss(group, id); }}
            title="Dismiss until the gap grows"
            className="px-1 py-0.5 text-xs leading-none hover:text-amber-100"
          >
            ×
          </button>
        )
      )}
    </span>
  );
}

/** "Show dismissed (n)" toggle; nothing when none are dismissed. */
export function DismissedToggle({ count, show, onChange }: { count: number; show: boolean; onChange: (v: boolean) => void }) {
  if (!count) return null;
  return (
    <label className="inline-flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer">
      <input type="checkbox" checked={show} onChange={e => onChange(e.target.checked)} />
      Show dismissed ({count})
    </label>
  );
}

export function SkippedNote({ skipped }: { skipped: SkippedGroup[] }) {
  if (!skipped.length) return null;
  return (
    <p className="text-xs text-gray-600">
      Cross-group check skipped: {skipped.map(s => `${GROUP_LABEL[s.group]} (${s.reason})`).join('; ')}
    </p>
  );
}
