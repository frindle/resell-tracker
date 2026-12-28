'use client';

import { useState } from 'react';
import { arrows, SERIES, TableToggle, Tip } from '@/components/charts';
import { extent, moneyAxis, niceScale, pos } from '@/components/chartMath';
import type { MonthCore } from '@/lib/budget/types';
import { dollars } from './look';

const LAST = '#8b95a5';

/** Running total of spending, day by day, over last month's line. */
export default function SpendLine({ running, days, now, last }: { running: MonthCore['running']; days: number; now: string; last: string }) {
  const [active, setActive] = useState<number | null>(null);
  const n = Math.max(days, running.last?.length ?? 0);
  const [lo, hi] = extent([...running.now, ...(running.last ?? [])], true);
  const scale = niceScale(lo, Math.max(hi, 100), 3);
  const x = (i: number) => (i / (n - 1)) * 100;
  const y = (v: number) => 100 - pos(v, scale.lo, scale.hi);
  const path = (v: number[]) => v.map((c, i) => `${i ? 'L' : 'M'}${x(i)} ${y(c)}`).join(' ');
  const at = running.now.length - 1;
  const say = (i: number) => [`Day ${i + 1}`, running.now[i] != null && `${now} ${dollars(running.now[i])}`, running.last?.[i] != null && `${last} ${dollars(running.last[i])}`].filter(Boolean).join(', ');
  if (at < 0) return null;
  return (
    <figure>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-300">
        <span className="mr-auto">Spending day by day</span>
        <span className="flex items-center gap-1.5 text-xs"><svg aria-hidden className="h-2 w-5"><path d="M0 4h20" stroke={SERIES.spending} strokeWidth={2} /></svg>{now}</span>
        {running.last && <span className="flex items-center gap-1.5 text-xs"><svg aria-hidden className="h-2 w-5"><path d="M0 4h20" stroke={LAST} strokeWidth={2} strokeDasharray="4 3" /></svg>{last}</span>}
      </figcaption>
      <div className="mt-6 flex gap-2">
        <div aria-hidden className="relative h-28 w-10 shrink-0">
          {scale.ticks.map(t => <span key={t} className="absolute right-0 translate-y-1/2 whitespace-nowrap text-xs tabular-nums text-gray-400" style={{ bottom: `${pos(t, scale.lo, scale.hi)}%` }}>{moneyAxis(t)}</span>)}
        </div>
        <div className="relative h-28 min-w-0 flex-1" onKeyDown={arrows} onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
          {scale.ticks.map(t => <div key={t} aria-hidden className={`absolute inset-x-0 border-t ${t === 0 ? 'border-gray-600' : 'border-gray-800'}`} style={{ bottom: `${pos(t, scale.lo, scale.hi)}%` }} />)}
          <svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" fill="none" strokeLinejoin="round" strokeLinecap="round">
            {running.last && <path d={path(running.last)} stroke={LAST} strokeWidth={2} strokeDasharray="4 5" vectorEffect="non-scaling-stroke" />}
            <path d={`${path(running.now)} L${x(at)} ${y(0)} L0 ${y(0)} Z`} fill={SERIES.spending} fillOpacity={0.12} />
            <path d={path(running.now)} stroke={SERIES.spending} strokeWidth={2} vectorEffect="non-scaling-stroke" />
          </svg>
          <span aria-hidden className="absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-gray-900" style={{ left: `${x(at)}%`, top: `${y(running.now[at])}%`, backgroundColor: SERIES.spending }} />
          {active != null && <span aria-hidden className="absolute inset-y-0 w-px bg-gray-500" style={{ left: `${x(active)}%` }} />}
          {Array.from({ length: n }, (_, i) => (
            <button key={i} type="button" aria-label={say(i)} tabIndex={i === (active ?? at) ? 0 : -1} onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => setActive(i)}
              className="absolute inset-y-0 -translate-x-1/2 focus-visible:outline-2 focus-visible:outline-blue-400" style={{ left: `${x(i)}%`, width: `${100 / n}%` }} />
          ))}
          {active != null && <Tip at={Math.min(72, Math.max(28, x(active)))}>{say(active)}</Tip>}
        </div>
      </div>
      <TableToggle head={['Day', now, ...(running.last ? [last] : [])]} rows={Array.from({ length: n }, (_, i) => [String(i + 1), running.now[i] == null ? '' : dollars(running.now[i]), ...(running.last ? [running.last[i] == null ? '' : dollars(running.last[i])] : [])])} />
    </figure>
  );
}
