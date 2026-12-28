'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, money } from '@/app/books/ui';
import { Meter } from '@/components/charts';
import { monthsBetween } from '@/lib/budget/dates';
import type { MonthCat, MonthPayload, TxnListRow, ViewProps } from '@/lib/budget/types';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-blue-400';
const BTN = `min-h-11 rounded-md bg-blue-600 px-4 text-sm text-white hover:bg-blue-500 disabled:opacity-50 ${FOCUS}`;
const QUIET = `min-h-11 rounded-md px-2 text-sm text-gray-300 underline hover:text-white ${FOCUS}`;
// The track is the same box on every row: the full width on a phone (the name sits above it), the middle column from sm up.
const GRID = 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-1 sm:grid-cols-[11rem_minmax(0,1fr)_11rem]';
const TRACK = 'left-1 right-1 sm:left-[calc(0.25rem+11rem+0.75rem)] sm:right-[calc(0.25rem+11rem+0.75rem)]';

const monthName = (m: string) => new Date(`${m}-01T12:00:00`).toLocaleString('en-US', { month: 'long', year: 'numeric' });
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const shortDay = (d: string, today: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' as const }), timeZone: 'UTC' });
const dollars = (c: number) => `$${Math.round(c / 100).toLocaleString('en-US')}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const toCents = (s: string): number | null | undefined => {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined;
};

/** One thin vertical line over the track box of a row. Every row and heading draws it at the same x with the full row height, so it reads as one line. */
function TodayLine({ pct, label }: { pct: number; label?: string }) {
  return (
    <div aria-hidden className={`pointer-events-none absolute inset-y-0 ${TRACK}`}>
      <div className={`absolute w-px bg-gray-100 ${label ? 'top-5 bottom-0' : 'inset-y-0'}`} style={{ left: `${pct}%` }} />
      {label && <span className="absolute top-0 whitespace-nowrap text-xs text-gray-300" style={{ left: `${pct}%`, transform: `translateX(${pct < 15 ? '0%' : pct > 85 ? '-100%' : '-50%'})` }}>{label}</span>}
    </div>
  );
}

function statusText(c: MonthCat) {
  if (c.leftCents == null) return '';
  if (c.leftCents < 0) return `over by ${money(-c.leftCents)}`;
  return `${money(c.leftCents)} left${c.status === 'ahead' ? ', ahead of pace' : ''}`;
}

type Note = { text: string; bad: boolean } | null;
const Say = ({ n }: { n: Note }) => n && <p role={n.bad ? 'alert' : 'status'} className={`text-sm ${n.bad ? 'text-red-400' : 'text-gray-300'}`}>{n.text}</p>;

function Drawer({ month, today, cat, tick, bump }: { month: string; today: string; cat?: MonthCat; tick: number; bump: () => void }) {
  const [rows, setRows] = useState<TxnListRow[] | null>(null);
  const [rowsErr, setRowsErr] = useState('');
  const [retry, setRetry] = useState(0);
  const [limitNote, setLimitNote] = useState<Note>(null);
  const [rollNote, setRollNote] = useState<Note>(null);
  const [standing, setStanding] = useState(cat?.standingCents != null ? (cat.standingCents / 100).toFixed(2) : '');
  const [override, setOverride] = useState(cat?.overrideCents != null ? (cat.overrideCents / 100).toFixed(2) : '');
  useEffect(() => {
    let live = true;
    api<{ rows: TxnListRow[] }>(`/api/budget/txns?month=${month}${cat ? `&categoryId=${cat.id}` : '&uncategorised=1'}`)
      .then(r => { if (!live) return; if (r.ok) { setRows(r.data.rows); setRowsErr(''); } else setRowsErr(r.data.error ?? 'Could not load these charges. Try again.'); });
    return () => { live = false; };
  }, [month, cat?.id, tick, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveLimit = async (value: string, forMonth: string) => {
    const limitCents = toCents(value);
    if (limitCents === undefined) return setLimitNote({ text: 'Enter an amount like 250 or 250.50.', bad: true });
    const r = await api('/api/budget/limits', 'PUT', { categoryId: cat!.id, month: forMonth, limitCents });
    if (!r.ok) return setLimitNote({ text: r.data.error ?? 'Could not save the limit. Try again.', bad: true });
    setLimitNote({ text: 'Limit saved', bad: false });
    bump();
  };
  const toggleRollover = async () => {
    const r = await api(`/api/budget/categories/${cat!.id}`, 'PATCH', { rolloverOn: !cat!.rollover });
    if (!r.ok) return setRollNote({ text: r.data.error ?? 'Could not change carry-over. Try again.', bad: true });
    setRollNote({ text: cat!.rollover ? 'Carry-over turned off' : 'Carry-over turned on', bad: false });
    bump();
  };

  return (
    <div className="space-y-3 rounded-md border border-gray-800 bg-gray-950 p-3">
      {cat && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {([['Every month', standing, setStanding, ''], [`Only ${monthName(month)}`, override, setOverride, month]] as const).map(([label, value, set, forMonth]) => (
              <div key={label} className="space-y-1">
                <label className="label" htmlFor={`limit-${forMonth || 'all'}-${cat.id}`}>{label}</label>
                <div className="flex gap-2">
                  <input id={`limit-${forMonth || 'all'}-${cat.id}`} type="number" inputMode="decimal" min="0" step="0.01" className="input min-h-11" value={value} placeholder="No limit" onChange={e => set(e.target.value)} />
                  <button type="button" className={`${BTN} shrink-0`} onClick={() => saveLimit(value, forMonth)}>Save limit</button>
                </div>
              </div>
            ))}
          </div>
          <Say n={limitNote} />
          <p className="text-xs text-gray-400">Leave a box empty and save to remove that limit.</p>
          <label className="flex min-h-11 items-center gap-2 text-sm text-gray-300">
            <input type="checkbox" className="size-4" checked={cat.rollover} onChange={toggleRollover} />
            Carry unspent money into the next month
          </label>
          <Say n={rollNote} />
        </div>
      )}
      {rowsErr ? (
        <div className="flex flex-wrap items-center gap-2 text-sm"><p role="alert" className="text-red-400">{rowsErr}</p><button type="button" className={QUIET} onClick={() => setRetry(n => n + 1)}>Try again</button></div>
      ) : rows == null ? <p className="text-sm text-gray-400">Loading...</p> : rows.length === 0 ? <p className="text-sm text-gray-400">No charges here this month.</p> : (
        <ul className="max-h-64 divide-y divide-gray-800 overflow-y-auto text-sm">
          {rows.map(r => {
            const mine = r.parts.filter(p => (cat ? p.categoryId === cat.id : p.categoryId == null)).reduce((t, p) => t + p.cents, 0);
            return (
              <li key={r.txnId} className="flex items-baseline justify-between gap-3 py-2">
                <span className="min-w-0"><span className="block truncate text-gray-100">{r.desc}</span><span className="text-xs text-gray-400">{shortDay(r.date, today)}</span></span>
                <span className="shrink-0 tabular-nums text-gray-100">{money(mine)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Row({ cat, todayPct, open, onToggle, month, today, tick, bump }: { cat: MonthCat; todayPct: number | null; open: boolean; onToggle: () => void; month: string; today: string; tick: number; bump: () => void }) {
  const limited = cat.limitCents != null;
  const status = statusText(cat);
  const tone = cat.status === 'over' ? 'over' : cat.status === 'ahead' ? 'ahead' : 'ok';
  const pct = limited ? (cat.limitCents! > 0 ? (cat.spentCents / cat.limitCents!) * 100 : cat.spentCents > 0 ? 100 : 0) : 0;
  return (
    <li>
      <div className="relative">
        {todayPct != null && limited && <TodayLine pct={todayPct} />}
        <button type="button" onClick={onToggle} aria-expanded={open} className={`${GRID} relative min-h-11 w-full items-center gap-y-2 py-3 text-left ${FOCUS}`}>
          <span className="relative truncate bg-gray-950 text-sm text-gray-100 sm:bg-transparent">{cat.name}</span>
          <span className="relative bg-gray-950 text-right text-sm tabular-nums sm:order-3 sm:col-start-3 sm:bg-transparent">
            <span className="block text-gray-100">{limited ? `${money(cat.spentCents)} of ${money(cat.limitCents)}` : money(cat.spentCents)}</span>
            {limited && <span className={`block text-xs ${cat.status === 'over' ? 'text-red-400' : cat.status === 'ahead' ? 'text-amber-400' : 'text-gray-400'}`}>{status}</span>}
            {cat.carryCents > 0 && <span className="block text-xs text-gray-400">+{money(cat.carryCents)} carried over</span>}
            {!limited && <span className="block text-xs text-gray-400 underline">Set a limit</span>}
          </span>
          {limited && <span className="col-span-2 sm:order-2 sm:col-span-1"><Meter pct={pct} tone={tone} label={`${cat.name}: ${status}`} /></span>}
        </button>
      </div>
      {open && <Drawer month={month} today={today} cat={cat} tick={tick} bump={bump} />}
    </li>
  );
}

export default function MonthView({ month, today, tick, bump }: ViewProps) {
  const [m, setM] = useState(month);
  const [seen, setSeen] = useState(month);
  if (seen !== month) { setSeen(month); setM(month); }
  const [data, setData] = useState<MonthPayload | null>(null);
  const [err, setErr] = useState('');
  const [sugNote, setSugNote] = useState<Note>(null);
  const [undoNote, setUndoNote] = useState<Note>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [sug, setSug] = useState<{ name: string; suggestedCents: number; currentCents: number | null }[] | null>(null);

  useEffect(() => {
    let live = true;
    api<MonthPayload>(`/api/budget/month?month=${m}`)
      .then(r => { if (!live) return; if (r.ok) { setData(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load this month. Try again in a moment.'); });
    return () => { live = false; };
  }, [m, tick]);

  if (!data || data.month !== m) return err ? <p role="alert" className="text-sm text-red-400">{err}</p> : <p className="text-sm text-gray-400">Loading...</p>;

  const thisMonth = today.slice(0, 7);
  const first = data.firstDataMonth && data.firstDataMonth < m ? data.firstDataMonth : m;
  const choices = monthsBetween(first < thisMonth ? first : thisMonth, m > thisMonth ? m : thisMonth);
  const step = (d: number) => { const i = choices.indexOf(m) + d; if (choices[i]) { setM(choices[i]); setOpen(null); setSug(null); setSugNote(null); } };

  if (!data.hasData) {
    return <p className="text-sm text-gray-300">No transactions yet. Connect your bank or import a file in Setup, and this page fills in.</p>;
  }

  const needs: { text: string; go: () => void }[] = [];
  const review = () => { window.location.hash = '#review'; };
  if (data.uncategorised.outCount > 0) needs.push({ text: `${plural(data.uncategorised.outCount, 'charge needs', 'charges need')} a category`, go: review });
  if (data.uncategorised.inCount > 0) needs.push({ text: `${plural(data.uncategorised.inCount, 'deposit', 'deposits')} (${money(data.uncategorised.inCents)}) ${data.uncategorised.inCount === 1 ? 'needs' : 'need'} a category`, go: review });
  const needCount = needs.length + (data.unreviewed ? 1 : 0);

  const u = data.uncategorised;
  const left = data.leftCents;
  const limited = data.categories.filter(c => c.limitCents != null);
  const free = data.categories.filter(c => c.limitCents == null);
  // Same base as safePerDayCents (lib/budget/month.ts): money still free in each limit, so left / days left = a day.
  const room = limited.reduce((t, c) => t + Math.max(0, c.leftCents ?? 0), 0);
  const over = limited.reduce((t, c) => t + Math.max(0, -(c.leftCents ?? 0)), 0);
  const headline = data.isCurrent
    ? limited.length
      ? room > 0 || over === 0 ? `${dollars(room)} left in your limits, about ${dollars(data.safePerDayCents ?? 0)} a day.${over > 0 ? ` ${dollars(over)} over in the rest.` : ''}` : `${dollars(over)} over your limits this month.`
      : left >= 0 ? `${dollars(left)} left this month.` : `${dollars(-left)} more spent than taken in this month.`
    : `${monthName(m)}: ${money(data.income.totalCents)} in, ${money(data.spendCents)} out, ${money(left)} left.`;
  const todayPct = data.isCurrent ? (data.dayOfMonth / data.daysInMonth) * 100 : null;

  const groups = new Map<string, MonthCat[]>();
  for (const c of limited) groups.set(c.groupName, [...(groups.get(c.groupName) ?? []), c]);
  const ordered = [...groups.entries()].sort((a, b) => Math.min(...a[1].map(c => c.sort)) - Math.min(...b[1].map(c => c.sort)));
  const rowProps = { todayPct, month: m, today, tick, bump };
  const spent = free.filter(c => c.spentCents !== 0);
  const idle = free.filter(c => c.spentCents === 0);
  const toggle = (k: string) => setOpen(open === k ? null : k);

  const suggest = async (apply: boolean) => {
    const r = await api<{ suggestions: { name: string; suggestedCents: number; currentCents: number | null }[]; applied: number }>('/api/budget/limits/suggest', 'POST', { apply });
    if (!r.ok) return setSugNote({ text: r.data.error ?? 'Could not work out suggestions. Try again.', bad: true });
    if (apply) { setSugNote({ text: `${plural(r.data.applied, 'limit', 'limits')} added`, bad: false }); setSug(null); bump(); } else setSug(r.data.suggestions.filter(s => s.currentCents == null));
  };
  const undoAuto = async () => {
    const r = await api('/api/budget/assign/undo-auto', 'POST', {});
    if (!r.ok) return setUndoNote({ text: r.data.error ?? 'Could not undo. Try again.', bad: true });
    setUndoNote({ text: 'Auto-sorting undone', bad: false });
    bump();
  };

  return (
    <div className="space-y-6">
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" aria-label="Previous month" className={`min-h-11 min-w-11 rounded-md border border-gray-700 text-gray-100 disabled:opacity-40 ${FOCUS}`} disabled={choices.indexOf(m) <= 0} onClick={() => step(-1)}>&lsaquo;</button>
        <select aria-label="Month" className="input min-h-11 w-auto" value={m} onChange={e => { setM(e.target.value); setOpen(null); setSug(null); setSugNote(null); }}>
          {choices.map(c => <option key={c} value={c}>{monthName(c)}</option>)}
        </select>
        <button type="button" aria-label="Next month" className={`min-h-11 min-w-11 rounded-md border border-gray-700 text-gray-100 disabled:opacity-40 ${FOCUS}`} disabled={choices.indexOf(m) >= choices.length - 1} onClick={() => step(1)}>&rsaquo;</button>
      </div>

      <h2 className="text-2xl font-semibold text-gray-100">{headline}</h2>

      {needCount > 0 && (
        <ul className="space-y-1">
          {data.unsortedCount > 0 && <li className="text-sm text-gray-300">Not final yet:</li>}
          {needs.map(n => <li key={n.text}><button type="button" className={`min-h-11 text-left text-sm text-gray-100 underline ${FOCUS}`} onClick={n.go}>{n.text}</button></li>)}
          {data.unreviewed ? <li><Link href="/books/bank" className={`inline-flex min-h-11 items-center text-sm text-gray-100 underline ${FOCUS}`}>{plural(data.unreviewed, 'charge still needs', 'charges still need')} sorting in Bank feed</Link></li> : null}
        </ul>
      )}

      <p className="flex flex-wrap gap-x-6 gap-y-1 text-sm tabular-nums text-gray-100">
        <span>Income {money(data.income.totalCents)}</span>
        <span>Spending {money(data.spendCents)}</span>
        <span>Left {money(left)}</span>
      </p>

      {limited.length > 0 && (
        <section aria-label="Limits" className="border-t border-gray-800 pt-4">
          <div className="relative">
            {todayPct != null && <div className="relative h-6"><TodayLine pct={todayPct} label={`Today, the ${ordinal(data.dayOfMonth)}`} /></div>}
            {ordered.map(([name, cats]) => (
              <div key={name}>
                <div className="relative">
                  {todayPct != null && <TodayLine pct={todayPct} />}
                  <h3 className="relative px-1 py-2 text-base text-gray-100">{name}</h3>
                </div>
                <ul>{cats.map(c => <Row key={c.id} cat={c} open={open === `c${c.id}`} onToggle={() => toggle(`c${c.id}`)} {...rowProps} />)}</ul>
              </div>
            ))}
          </div>
        </section>
      )}

      {(free.length > 0 || u.outCount + u.inCount > 0) && (
        <section aria-label="No limit" className="border-t border-gray-800 pt-4">
          <h3 className="px-1 py-2 text-base text-gray-100">{limited.length ? 'No limit set' : 'Spending'}</h3>
          <ul>
            {spent.map(c => <Row key={c.id} cat={c} open={open === `c${c.id}`} onToggle={() => toggle(`c${c.id}`)} {...rowProps} />)}
            {u.outCount + u.inCount > 0 && (
              <li>
                <button type="button" onClick={() => toggle('u')} aria-expanded={open === 'u'} className={`${GRID} min-h-11 w-full items-center py-3 text-left ${FOCUS}`}>
                  <span className="text-sm text-gray-100">Uncategorised</span>
                  <span className="text-right text-sm tabular-nums text-gray-100 sm:col-start-3">{u.outCount > 0 && money(u.outCents)}{u.outCount > 0 && u.inCount > 0 && ', '}{u.inCount > 0 && `+${money(u.inCents)} in`}</span>
                </button>
                {open === 'u' && <Drawer month={m} today={today} tick={tick} bump={bump} />}
              </li>
            )}
          </ul>
          {idle.length > 0 && (
            <details>
              <summary className={`cursor-pointer px-1 py-3 text-sm text-gray-300 ${FOCUS}`}>{idle.length} more with nothing spent</summary>
              <ul>{idle.map(c => <Row key={c.id} cat={c} open={open === `c${c.id}`} onToggle={() => toggle(`c${c.id}`)} {...rowProps} />)}</ul>
            </details>
          )}
        </section>
      )}

      <section className="space-y-3 border-t border-gray-800 pt-4 text-xs text-gray-400">
        <p>{data.mode === 'links' ? 'Counting only charges you marked personal (books on).' : 'Counting every charge on these accounts (books off).'}</p>
        {data.pending.count > 0 && <p>Pending, not counted yet: {data.pending.count}</p>}
        {data.excludedCents !== 0 && <p>Set aside, not counted (transfers, card payments, business): {money(Math.abs(data.excludedCents))}</p>}
        {data.autoSortedCount > 0 && <p>Auto-sorted {plural(data.autoSortedCount, 'charge', 'charges')}. <button type="button" className={`${QUIET} text-xs`} onClick={undoAuto}>Undo</button></p>}
        <Say n={undoNote} />
        {data.reselling && (
          <div className="space-y-1">
            <p className="text-sm text-gray-300">Reselling this month (from your books, not added to the totals above)</p>
            <ul className="space-y-0.5 tabular-nums">
              {data.reselling.byBusiness.map(b => <li key={b.business}>{b.business.charAt(0).toUpperCase() + b.business.slice(1)} profit {money(b.profitCents)}</li>)}
              <li>Owner draws {money(data.reselling.drawsCents)}</li>
              <li>Owner contributions {money(data.reselling.contributionsCents)}</li>
            </ul>
          </div>
        )}
        <div className="space-y-2">
          <button type="button" className={QUIET} onClick={() => suggest(false)}>Suggest limits from my average</button>
          <Say n={sugNote} />
          {sug && (sug.length === 0 ? <p>Nothing to suggest yet. This needs at least two full months of data, and only fills categories with no limit.</p> : (
            <div className="space-y-2">
              <ul className="space-y-0.5 tabular-nums">{sug.map(s => <li key={s.name}>{s.name}: {money(s.suggestedCents)} a month</li>)}</ul>
              <button type="button" className={BTN} onClick={() => suggest(true)}>Add {plural(sug.length, 'limit', 'limits')}</button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
