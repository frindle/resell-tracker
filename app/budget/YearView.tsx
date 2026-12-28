'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '@/app/books/ui';
import type { ViewProps } from '@/lib/budget/types';
import type { YearCell, YearPayload, YearRow } from '@/lib/budget/year';
import { saveLimits } from './CategoryRows';
import { dollars, FOCUS, LINK, monthName, monthOnly, plural, PRIMARY, QUIET, toCents, type Tools } from './look';

const sum = (list: (number | null)[]) => list.reduce<number>((s, c) => s + (c ?? 0), 0);
const andList = (l: string[]) => new Intl.ListFormat('en-US').format(l);
const NAME = 'sticky left-0 z-10 w-32 min-w-32 bg-gray-950 py-2 pr-3 text-left font-normal sm:w-48 sm:min-w-48';
const CELL = 'min-w-18 text-right';

/** One category in one month. Saving here only sets that month (or the months after it), never the limit for every month. */
function CellForm({ row, at, data, tools, onClose }: { row: YearRow; at: number; data: YearPayload; tools: Tools; onClose: () => void }) {
  const cell = row.cells[at]!, month = monthOnly(data.months[at]);
  const [v, setV] = useState(cell.limitCents == null ? '' : String(cell.limitCents / 100));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(to: number) {
    const limitCents = toCents(v);
    if (limitCents === undefined) return setErr('Enter an amount like 250 or 250.50.');
    const todo = data.months.slice(at, to).flatMap((m, n) => {
      const was = row.cells[at + n]!.overrideCents;
      return was === limitCents ? [] : [{ categoryId: row.categoryId!, month: m, limitCents, was }];
    });
    if (!todo.length) return onClose();
    setBusy(true);
    const e = await saveLimits(todo);
    setBusy(false);
    if (e) return setErr(e);
    tools.done(`${row.name}: ${limitCents == null ? 'own limit removed' : dollars(limitCents)} for ${month}${to > at + 1 ? ' to December' : ''}.`,
      () => saveLimits(todo.map(c => ({ ...c, limitCents: c.was }))));
    onClose();
  }
  return (
    <form className="space-y-3 rounded-lg bg-gray-900 p-4" onSubmit={e => { e.preventDefault(); save(at + 1); }} onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <p className="text-sm text-gray-300">
        <span className="text-base font-medium text-white">{row.name}, {monthName(data.months[at])}</span><br />
        {cell.billCents > 0 && `${dollars(cell.billCents)} due from Bills. `}
        {cell.overrideCents != null ? 'This month has its own limit. Empty the box to remove it.' : cell.limitCents != null ? `The limit is ${dollars(cell.limitCents)} every month.` : `No limit yet. ${dollars(cell.cents)} is the usual month plus bills.`}
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="block w-32 text-sm text-gray-300">Limit
          <span className="relative mt-1 block"><span aria-hidden className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
            <input autoFocus inputMode="decimal" placeholder="None" value={v} onChange={e => setV(e.target.value)} className="input min-h-11 pl-7!" /></span>
        </label>
        <button disabled={busy} className={PRIMARY}>Save {month}</button>
        {at < 11 && <button type="button" disabled={busy} onClick={() => save(12)} className={QUIET}>Save {month} to December</button>}
        <button type="button" onClick={onClose} className={QUIET}>Cancel</button>
      </div>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
    </form>
  );
}

export default function YearView({ today, tick, tools }: ViewProps & { tools: Tools }) {
  const now = Number(today.slice(0, 4));
  const [year, setYear] = useState(today.slice(5, 7) === '12' ? now + 1 : now); // in December the year to plan is the next one
  const [data, setData] = useState<YearPayload | null>(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<{ id: number; at: number } | null>(null);
  const [every, setEvery] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let live = true;
    api<YearPayload>(`/api/budget/year?year=${year}`)
      .then(r => { if (!live) return; if (r.ok) { setData(r.data); setErr(''); } else setErr(r.data.error ?? 'Could not load the year.'); })
      .catch(() => { if (live) setErr('Could not reach the server. Try again in a moment.'); });
    return () => { live = false; };
  }, [year, tick]);
  // Start at this month. Only when another year is shown, so saving a limit does not move the table.
  const shown = data?.year;
  useEffect(() => {
    const el = box.current, head = el?.querySelector<HTMLElement>('[aria-current=date]');
    if (el) el.scrollLeft = head ? head.offsetLeft - el.querySelector('th')!.offsetWidth : 0;
  }, [shown]);

  if (!data) return err ? <p role="alert" className="text-sm text-red-400">{err}</p> : <p className="text-sm text-gray-400">Loading...</p>;

  const { months, currentMonth, incomeByMonth: income, spendByMonth: spend } = data;
  const ahead = months.map(m => m >= currentMonth);
  const left = months.map((_, n) => (income[n] == null || spend[n] == null ? null : income[n] - spend[n]));
  const from = left.findIndex(c => c != null);
  const running = left.map((c, n) => (c == null ? null : sum(left.slice(0, n + 1))));
  const total = sum(left), short = months.filter((_, n) => ahead[n] && (left[n] ?? 0) < 0).map(monthOnly);
  const span = from > 0 ? `${monthOnly(months[from])} to December ${data.year}` : String(data.year);
  const plans = ahead[11], noPay = plans && data.incomeFrom == null;

  const quiet = data.rows.filter(r => r.cells.every(c => !c?.cents));
  const rows = every ? data.rows : data.rows.filter(r => !quiet.includes(r));
  const groups = [...new Set(rows.map(r => r.groupName))];
  const close = () => { if (open) document.getElementById(`year-${open.id}-${open.at}`)?.focus(); setOpen(null); };
  const amount = (c: number | null) => (c == null ? '' : Math.round(c / 100) === 0 ? '$0' : dollars(c));
  const tone = (n: number) => (ahead[n] ? 'text-gray-300' : 'text-white');

  const line = (name: string, cells: (number | null)[], end: number | null, signed = false) => (
    <tr>
      <th scope="row" className={`${NAME} text-gray-200`}>{name}</th>
      {cells.map((c, n) => <td key={n} className={`${CELL} px-2 py-2 ${signed && (c ?? 0) < 0 ? 'text-red-400' : tone(n)}`}>{amount(c)}</td>)}
      <td className={`${CELL} py-2 pl-2 font-medium ${signed && (end ?? 0) < 0 ? 'text-red-400' : 'text-white'}`}>{amount(end)}</td>
    </tr>
  );
  const editable = (r: YearRow, c: YearCell | null, n: number) => c && ahead[n] && r.categoryId != null && tools.cats.some(k => k.id === r.categoryId && !k.archived);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-white">
          {noPay ? `${data.year}: ${dollars(sum(spend))} of spending planned.`
            : from < 0 ? `${data.year}: nothing here yet.`
              : `${span}: ${plans ? 'about ' : ''}${dollars(Math.abs(total))} ${total < 0 ? 'short' : 'left over'}.`}
          {!noPay && short.length > 0 && <span className="block text-sm font-normal text-red-400">{short.length === 12 ? 'Every month runs' : `${andList(short)} ${short.length === 1 ? 'runs' : 'run'}`} short.</span>}
        </h2>
        <div className="flex gap-2">
          {Array.from({ length: now + 2 - data.firstYear }, (_, n) => data.firstYear + n).map(y => (
            <button key={y} aria-pressed={y === data.year} onClick={() => { setYear(y); setOpen(null); }} className={`${QUIET} aria-pressed:border-blue-500 aria-pressed:text-white`}>{y}</button>
          ))}
        </div>
      </div>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
      {plans && (
        <p className="max-w-2xl text-sm text-gray-400">
          Months ahead use your limits, your bills and your usual spending. Tap an amount to change that month.
          {data.incomeFrom !== 'bills' && <> {data.incomeFrom ? 'Income ahead is your usual month.' : 'No income is known yet.'} <a href="#bills" className={LINK}>Confirm your pay in Bills</a> to plan with the real amounts.</>}
        </p>
      )}
      <div ref={box} role="region" aria-label={`${data.year}, month by month`} tabIndex={0} className={`@container overflow-x-auto ${FOCUS}`}>
        <table className="w-full border-separate border-spacing-0 text-sm tabular-nums">
          <thead>
            <tr>
              <th scope="col" className={NAME}><span className="sr-only">Category</span></th>
              {months.map(m => <th key={m} scope="col" aria-current={m === currentMonth ? 'date' : undefined} className={`${CELL} px-2 py-2 font-medium ${m === currentMonth ? 'text-white underline decoration-blue-500 decoration-2 underline-offset-8' : 'text-gray-400'}`}>{monthName(m, 'short').slice(0, 3)}</th>)}
              <th scope="col" className={`${CELL} py-2 pl-2 font-medium text-gray-400`}>Year</th>
            </tr>
          </thead>
          <tbody>
            {!noPay && line('Income', income, sum(income))}
            {line('Spending', spend, sum(spend))}
            {!noPay && line('Left over', left, total, true)}
            {!noPay && line('Running total', running, null, true)}
          </tbody>
          {groups.map(g => (
            <tbody key={g}>
              <tr><th scope="rowgroup" colSpan={14} className="border-b border-gray-800 pb-1 pt-5 text-left text-sm font-medium text-gray-400"><span className="sticky left-0">{g || 'Not sorted'}</span></th></tr>
              {rows.filter(r => r.groupName === g).flatMap(r => {
                const at = open && open.id === r.categoryId ? open.at : null;
                return [
                  <tr key={r.categoryId ?? 'none'}>
                    <th scope="row" className={`${NAME} text-gray-200`}>{r.name}</th>
                    {r.cells.map((c, n) => editable(r, c, n) ? (
                      <td key={n} className={CELL}>
                        <button id={`year-${r.categoryId}-${n}`} aria-expanded={at === n} aria-label={`${r.name}, ${monthOnly(months[n])}: ${dollars(c!.cents)}. Change`} onClick={() => setOpen(at === n ? null : { id: r.categoryId!, at: n })}
                          className={`min-h-11 w-full rounded-md px-2 text-right hover:bg-gray-800 aria-expanded:bg-gray-800 ${tone(n)} ${FOCUS}`}>{amount(c!.cents)}</button>
                      </td>
                    ) : <td key={n} className={`${CELL} px-2 py-2 ${tone(n)}`}>{amount(c?.cents ?? null)}</td>)}
                    <td className={`${CELL} py-2 pl-2 font-medium text-white`}>{amount(r.totalCents)}</td>
                  </tr>,
                  at != null && (
                    <tr key={`${r.categoryId}-edit`}><td colSpan={14} className="pb-3"><div className="sticky left-0 w-[100cqi]"><CellForm key={at} row={r} at={at} data={data} tools={tools} onClose={close} /></div></td></tr>
                  ),
                ];
              })}
            </tbody>
          ))}
        </table>
      </div>
      {quiet.length > 0 && <button onClick={() => setEvery(e => !e)} aria-expanded={every} className={`min-h-11 ${LINK}`}>{every ? 'Hide' : 'Show'} {plural(quiet.length, 'category', 'categories')} with nothing in {data.year}</button>}
    </div>
  );
}
