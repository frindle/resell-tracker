'use client';

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { extent, moneyAxis, niceScale, placeLabels, pos } from './chartMath';

export const SERIES = { spending: '#338ced', resell: '#338ced', second: '#e76624', income: '#00a888' };

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-400';
const TONES = {
  ok: ['bg-blue-950', 'bg-blue-500'],
  ahead: ['bg-amber-950', 'bg-amber-500'],
  over: ['bg-red-950', 'bg-red-500'],
};

export function Meter({ pct, todayPct, tone, label }: { pct: number; todayPct?: number | null; tone: 'ok' | 'ahead' | 'over'; label: string }) {
  const clamp = (n: number) => (Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0);
  const now = clamp(pct);
  const [track, fill] = TONES[tone];
  return (
    // The today line reaches 12px past the track so rows with py-3 draw one unbroken line.
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(now)} aria-valuetext={label} className="relative h-2">
      <div className={`absolute inset-0 overflow-hidden rounded-full ${track}`}>
        <div className={`h-full rounded-full ${fill} transition-[width] duration-300 motion-reduce:transition-none`} style={{ width: `${now}%` }} />
      </div>
      {todayPct != null && <div aria-hidden className="pointer-events-none absolute -inset-y-3 w-px bg-gray-100" style={{ left: `${clamp(todayPct)}%` }} />}
    </div>
  );
}

export function arrows(e: KeyboardEvent<HTMLElement>) {
  const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (!d) return;
  const b = Array.from(e.currentTarget.querySelectorAll('button'));
  b[b.indexOf(e.target as HTMLButtonElement) + d]?.focus();
  e.preventDefault();
}

function Frame({ title, scale, zero, labels, children }: {
  title: string;
  scale: { ticks: number[]; lo: number; hi: number };
  zero: boolean;
  labels: { text: string; at: number }[];
  children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 7px a character is a safe width for text-xs digits and letters.
  const shown = placeLabels(labels.map(l => ({ at: l.at, w: l.text.length * 7 })), width);
  return (
    <figure className="space-y-1">
      <figcaption className="text-base text-gray-100">{title}</figcaption>
      <div className="flex gap-2 py-6">
        <div className="relative h-48 w-14 shrink-0" aria-hidden>
          {scale.ticks.map(t => (
            <span key={t} className="absolute right-0 translate-y-1/2 whitespace-nowrap text-xs tabular-nums text-gray-400" style={{ bottom: `${pos(t, scale.lo, scale.hi)}%` }}>{moneyAxis(t)}</span>
          ))}
        </div>
        <div className="relative h-48 min-w-0 flex-1">
          {scale.ticks.map(t => (
            <div key={t} aria-hidden className={`absolute inset-x-0 border-t ${zero && t === 0 ? 'border-gray-600' : 'border-gray-800'}`} style={{ bottom: `${pos(t, scale.lo, scale.hi)}%` }} />
          ))}
          {children}
        </div>
      </div>
      <div ref={row} aria-hidden className="relative ml-16 h-4 text-xs text-gray-400">
        {shown.map(s => <span key={s.i} className="absolute whitespace-nowrap" style={{ left: s.left }}>{labels[s.i].text}</span>)}
      </div>
    </figure>
  );
}

export function Tip({ at, children }: { at: number; children: ReactNode }) {
  return (
    <div aria-hidden className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-xs tabular-nums text-gray-100" style={{ left: `${Math.min(75, Math.max(25, at))}%` }}>{children}</div>
  );
}

export function TableToggle({ head, rows }: { head: string[]; rows: string[][] }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`min-h-11 rounded-md px-1 text-sm text-gray-300 underline underline-offset-2 hover:text-white ${FOCUS}`}>{open ? 'Hide table' : 'Show as table'}</button>
      {open && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-gray-400"><tr>{head.map((h, i) => <th key={i} scope="col" className={`py-1 font-medium ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-gray-800">{r.map((c, j) => <td key={j} className={`py-1 tabular-nums ${j ? 'text-right text-gray-100' : 'text-left text-gray-300'}`}>{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function MonthColumns({ months, series, format, title, selectedKey }: {
  months: { key: string; label: string; values: (number | null)[] }[];
  series: { name: string; color: string }[];
  format: (cents: number) => string;
  title: string;
  selectedKey?: string;
}) {
  const [active, setActive] = useState<number | null>(null);
  const n = months.length;
  const scale = niceScale(...extent(months.flatMap(m => m.values), true));
  const fmt = (v: number | null | undefined) => (v == null ? 'no data' : format(v));
  const text = (m: (typeof months)[number]) => `${m.label}: ${series.map((s, i) => `${series.length > 1 ? `${s.name} ` : ''}${fmt(m.values[i])}`).join(', ')}`;
  const current = active == null ? undefined : months[active];
  return (
    <div>
      <Frame title={title} scale={scale} zero labels={months.map((m, i) => ({ text: m.label, at: ((i + 0.5) / n) * 100 }))}>
        <div className="absolute inset-0 flex" onKeyDown={arrows} onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
          {months.map((m, i) => (
            <button key={m.key} type="button" aria-label={text(m)} tabIndex={i === (active ?? n - 1) ? 0 : -1} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)} className={`flex h-full min-w-0 flex-1 justify-center gap-0.5 px-px ${active === i ? 'bg-gray-800/60' : ''} ${FOCUS}`}>
              {series.map((s, j) => {
                const v = m.values[j];
                if (v == null || v === 0) return <span key={j} className="h-full max-w-6 flex-1" />;
                const bottom = pos(Math.min(v, 0), scale.lo, scale.hi);
                return (
                  <span key={j} className="relative h-full max-w-6 flex-1">
                    <span className={`absolute inset-x-0 ${v > 0 ? 'rounded-t-[4px]' : 'rounded-b-[4px]'}`} style={{ bottom: `${bottom}%`, height: `${pos(Math.max(v, 0), scale.lo, scale.hi) - bottom}%`, minHeight: 2, backgroundColor: series.length === 1 && selectedKey && m.key !== selectedKey ? '#4b5563' : s.color }} />
                  </span>
                );
              })}
            </button>
          ))}
          {current && (
            <Tip at={(((active ?? 0) + 0.5) / n) * 100}>
              <div>{current.label}</div>
              {series.map((s, i) => <div key={i}>{series.length > 1 ? `${s.name}: ` : ''}{fmt(current.values[i])}</div>)}
            </Tip>
          )}
        </div>
      </Frame>
      {series.length > 1 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-300">
          {series.map((s, i) => <li key={i} className="flex items-center gap-1.5"><span aria-hidden className="size-2 rounded-sm" style={{ backgroundColor: s.color }} />{s.name}</li>)}
        </ul>
      )}
      <TableToggle head={['Month', ...series.map(s => s.name)]} rows={months.map(m => [m.label, ...series.map((_, i) => fmt(m.values[i]))])} />
    </div>
  );
}

export function LineChart({ points, color, format, title, marks }: {
  points: { key: string; label: string; cents: number }[];
  color: string;
  format: (cents: number) => string;
  title: string;
  marks?: { key: string; text: string }[];
}) {
  const [active, setActive] = useState<number | null>(null);
  const n = points.length;
  if (n === 0) return <p className="text-sm text-gray-400">{title}: nothing to chart yet.</p>;
  const [lo, hi] = extent(points.map(p => p.cents), false);
  const scale = niceScale(lo, hi);
  const x = (i: number) => (n === 1 ? 50 : (i / (n - 1)) * 100);
  const y = (i: number) => 100 - pos(points[i].cents, scale.lo, scale.hi);
  const low = points.reduce((m, p, i) => (p.cents < points[m].cents ? i : m), 0);
  const line = points.map((_, i) => `${i ? 'L' : 'M'}${x(i)} ${y(i)}`).join(' ');
  // One tag per point: a caller's mark wins over the last value and the lowest value.
  const tags = new Map<number, { text: string; below: boolean }>();
  // The line arrives from the left: put the end label on the side away from it.
  tags.set(n - 1, { text: format(points[n - 1].cents), below: n > 1 && points[n - 2].cents > points[n - 1].cents });
  if (low !== n - 1) tags.set(low, { text: format(points[low].cents), below: true });
  for (const m of marks ?? []) {
    const i = points.findIndex(p => p.key === m.key);
    if (i >= 0) tags.set(i, { text: m.text, below: false });
  }
  const w = 100 / Math.max(n - 1, 1);
  const dot = (i: number, k: string) => <span key={k} aria-hidden className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-gray-950" style={{ left: `${x(i)}%`, top: `${y(i)}%`, backgroundColor: color }} />;
  return (
    <div>
      <Frame title={title} scale={scale} zero={lo <= 0 && hi >= 0} labels={points.map((p, i) => ({ text: p.label, at: x(i) }))}>
        <div className="absolute inset-y-0 inset-x-1" onKeyDown={arrows} onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
          <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible">
            <path d={`${line} L${x(n - 1)} 100 L${x(0)} 100 Z`} fill={color} fillOpacity={0.1} />
            <path d={line} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>
          {[...tags.keys()].map(i => dot(i, `d${i}`))}
          {active != null && !tags.has(active) && dot(active, 'a')}
          {[...tags].map(([i, t]) => (
            <span key={i} aria-hidden className="absolute whitespace-nowrap text-xs tabular-nums text-gray-100 [text-shadow:0_0_3px_#030712,0_0_3px_#030712,0_0_6px_#030712]" style={{ left: `${x(i)}%`, top: `${y(i)}%`, transform: `translate(${x(i) < 15 ? '0%' : x(i) > 85 ? '-100%' : '-50%'}, ${(y(i) < 15 || (y(i) <= 85 && t.below)) ? '8px' : 'calc(-100% - 8px)'})` }}>{t.text}</span>
          ))}
          {points.map((p, i) => (
            <button key={p.key} type="button" aria-label={`${p.label}: ${format(p.cents)}`} tabIndex={i === (active ?? n - 1) ? 0 : -1} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)} className={`absolute inset-y-0 ${FOCUS}`} style={{ left: `${Math.max(0, x(i) - w / 2)}%`, width: `${Math.min(100, x(i) + w / 2) - Math.max(0, x(i) - w / 2)}%` }} />
          ))}
          {active != null && <Tip at={x(active)}>{points[active].label}: {format(points[active].cents)}</Tip>}
        </div>
      </Frame>
      <TableToggle head={['Date', 'Amount']} rows={points.map(p => [p.label, format(p.cents)])} />
    </div>
  );
}
