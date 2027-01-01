'use client';

import { useEffect, useState } from 'react';
import { api, money } from '@/app/books/ui';
import { Meter } from '@/components/charts';
import type { LimitPutIn, MonthCat, TxnListRow } from '@/lib/budget/types';
import { CategoryChip } from './CategoryPicker';
import { CatIcon, Chevron, dollars, FOCUS, LINK, look, monthOnly, plural, QUIET, shortDay, toCents, type Tools } from './look';

export type RowCtx = { month: string; today: string; tick: number; tools: Tools; cats: MonthCat[] };
type Slim = { id: number; name: string; groupName: string };

/** Saves every change or none of them. */
export async function saveLimits(changes: LimitPutIn[]): Promise<string | null> {
  const r = await api('/api/budget/limits', 'PUT', { changes });
  return r.ok ? null : r.data.error ?? 'Could not save the limit. Try again.';
}
export const saveLimit = (categoryId: number, month: string, limitCents: number | null) => saveLimits([{ categoryId, month, limitCents }]);

/** The charges behind a row. Every one carries its category button, so a wrong one is fixed right here. */
export function Charges({ query, categoryId, ctx }: { query: string; categoryId: number | null; ctx: Omit<RowCtx, 'month' | 'cats'> }) {
  const [rows, setRows] = useState<TxnListRow[] | null>(null);
  const [err, setErr] = useState('');
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    // hidden=1 brings every part along, so a split opened from here never loses one
    api<{ rows: TxnListRow[] }>(`/api/budget/txns?${query}&hidden=1`).then(r => {
      if (!live) return;
      if (r.ok) { setRows(r.data.rows); setErr(''); } else setErr(r.data.error ?? 'Could not load the charges.');
    });
    return () => { live = false; };
  }, [query, ctx.tick, again]);
  if (err) return <p role="alert" className="text-sm text-red-400">{err} <button onClick={() => setAgain(a => a + 1)} className={`min-h-11 ${LINK}`}>Try again</button></p>;
  if (!rows) return <p className="text-sm text-gray-400">Loading charges...</p>;
  const month = new URLSearchParams(query).get('month') ?? '';
  // A hidden charge or part stays listed in its category, each on its own line, and adds nothing.
  const list = rows.filter(r => !r.open).flatMap(r => r.parts.map((p, i) => ({ r, p, key: `${r.txnId}-${i}`, off: r.hidden || !!p.hidden }))).filter(x => x.p.categoryId === categoryId && x.p.date.startsWith(month) && (categoryId != null || !x.off));
  if (!list.length) return <p className="text-sm text-gray-400">No charges here.</p>;
  return (
    <ul className="divide-y divide-gray-800">
      {list.map(({ r, p: { cents, date }, key, off }) => {
        return (
          <li key={key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2 sm:grid-cols-[4rem_minmax(0,1fr)_11rem_6rem]">
            <span className="hidden text-sm tabular-nums text-gray-400 sm:block">{shortDay(date, ctx.today)}</span>
            <span className="min-w-0 text-sm text-gray-100">
              <span className="block truncate" title={r.desc}>{r.desc}</span>
              {r.items && <span className="block truncate text-xs text-gray-300" title={r.items}>{r.items}</span>}
              {r.note && <span className="block truncate text-xs text-amber-200" title={r.note}>{r.note}</span>}
              <span className="block truncate text-xs text-gray-400"><span className="sm:hidden">{shortDay(date, ctx.today)}, </span>{r.accountName}{off && ', hidden, not counted'}{Math.abs(r.amountCents) > Math.abs(r.countedCents) && `, your part of ${money(Math.abs(r.amountCents))}`}</span>
            </span>
            <span className={`text-right text-sm tabular-nums sm:order-last ${off ? 'text-gray-400' : cents > 0 ? 'text-emerald-300' : 'text-gray-100'}`}>{cents > 0 ? '+' : ''}{money(Math.abs(cents))}</span>
            <span className="col-span-2 min-w-0 sm:col-span-1"><CategoryChip row={r} tools={ctx.tools} /></span>
          </li>
        );
      })}
    </ul>
  );
}

function LimitForm({ cat, ctx }: { cat: MonthCat; ctx: RowCtx }) {
  const text = (c: number | null) => (c == null ? '' : String(c / 100));
  const [every, setEvery] = useState(text(cat.standingCents));
  const [only, setOnly] = useState(text(cat.overrideCents));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const name = monthOnly(ctx.month);

  async function save() {
    const changes = [{ month: `${ctx.month}+`, typed: toCents(every), was: cat.standingCents }, { month: ctx.month, typed: toCents(only), was: cat.overrideCents }];
    if (changes.some(c => c.typed === undefined)) return setErr('Enter an amount like 250 or 250.50.');
    const todo = changes.filter(c => c.typed !== c.was);
    if (!todo.length) return;
    setBusy(true);
    const e = await saveLimits(todo.map(c => ({ categoryId: cat.id, month: c.month, limitCents: c.typed! })));
    setBusy(false); setErr(e ?? '');
    if (!e) ctx.tools.done(`Limit saved for ${cat.name}.`, () => saveLimits(todo.map(c => ({ categoryId: cat.id, month: c.month, limitCents: c.was }))));
  }
  async function rollover(on: boolean) {
    const patch = async (v: boolean) => { const r = await api(`/api/budget/categories/${cat.id}`, 'PATCH', { rolloverOn: v }); return r.ok ? null : r.data.error ?? 'Could not save. Try again.'; };
    const e = await patch(on);
    if (e) return setErr(e);
    ctx.tools.done(on ? `${cat.name} now carries unspent money into the next month.` : `${cat.name} starts fresh every month.`, () => patch(!on));
  }
  const box = (label: string, v: string, set: (s: string) => void) => (
    <label className="block w-32 text-sm text-gray-300">{label}
      <span className="relative mt-1 block"><span aria-hidden className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
        <input inputMode="decimal" placeholder="None" value={v} onChange={e => set(e.target.value)} className="input min-h-11 pl-7!" /></span>
    </label>
  );
  return (
    <form className="space-y-3" onSubmit={e => { e.preventDefault(); save(); }}>
      <div className="flex flex-wrap items-end gap-3">
        {box(`From ${name} on`, every, setEvery)}
        {box(`Only ${name}`, only, setOnly)}
        <button disabled={busy} className={QUIET}>Save limit</button>
      </div>
      <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300">
        <input type="checkbox" checked={cat.rollover} onChange={e => rollover(e.target.checked)} className="size-5 accent-blue-500" />
        Carry unspent money into the next month
      </label>
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
    </form>
  );
}

/** What a category can give away this month: what is left of this month's limit. Carried-over savings stay where they are. */
const spare = (c: MonthCat) => Math.min(c.leftCents ?? 0, c.limitCents ?? 0);

/** Over the limit: move money from another category, for this month only, so the whole budget stays the same size. */
function Cover({ cat, over, limit, ctx }: { cat: MonthCat; over: number; limit: number; ctx: RowCtx }) {
  const from = ctx.cats.filter(c => c.id !== cat.id && !c.archived && spare(c) > 0).sort((a, b) => spare(b) - spare(a));
  const [pick, setPick] = useState(0);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const src = from.find(c => c.id === pick) ?? from[0];
  if (!src) return null;
  const cents = Math.min(over, spare(src));

  async function move() {
    setBusy(true);
    const e = await saveLimits([{ categoryId: cat.id, month: ctx.month, limitCents: limit + cents }, { categoryId: src.id, month: ctx.month, limitCents: src.limitCents! - cents }]);
    if (e) { setBusy(false); return setErr(e); }
    // Stays busy after a move, because a second one would use the old limits. The new limit remounts this form.
    ctx.tools.done(`Moved ${money(cents)} from ${src.name} to ${cat.name} for ${monthOnly(ctx.month)}.`,
      () => saveLimits([cat, src].map(c => ({ categoryId: c.id, month: ctx.month, limitCents: c.overrideCents }))));
  }
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); move(); }}>
      <label className="block min-w-0 text-sm text-gray-300">Cover it with money from
        <select value={src.id} onChange={e => setPick(Number(e.target.value))} className="input mt-1 min-h-11">
          {from.map(c => <option key={c.id} value={c.id}>{c.name}, {dollars(spare(c))} left</option>)}
        </select>
      </label>
      <button disabled={busy} className={QUIET}>Move {money(cents)}</button>
      {err && <p role="alert" className="w-full text-sm text-red-400">{err}</p>}
    </form>
  );
}

function statusText(c: MonthCat): { text: string; tone: string } {
  if (c.leftCents == null) return { text: '', tone: '' };
  if (c.status === 'over') return { text: `${dollars(-c.leftCents)} over`, tone: 'text-red-400' };
  return { text: `${dollars(c.leftCents)} left${c.status === 'ahead' ? ', spending fast' : ''}`, tone: c.status === 'ahead' ? 'text-amber-300' : 'text-gray-400' };
}

/** One spending category. `scale` is the largest category's spending, for the bar when no category has a limit. */
export function CategoryRow({ cat, open, onToggle, todayPct, scale, total, ctx }: { cat: MonthCat; open: boolean; onToggle: () => void; todayPct: number | null; scale: number | null; total: number; ctx: RowCtx }) {
  const has = cat.limitCents != null, avail = cat.availableCents ?? 0;
  const pct = avail > 0 ? (cat.spentCents / avail) * 100 : cat.spentCents > 0 ? 100 : 0;
  const st = statusText(cat);
  const sub = [has ? st.text : total > 0 && cat.spentCents > 0 ? `${Math.max(1, Math.round((cat.spentCents / total) * 100))}% of spending` : '', cat.carryCents > 0 ? `${dollars(cat.carryCents)} carried over` : ''].filter(Boolean).join(', ');
  return (
    <li className={open ? 'rounded-lg bg-gray-900' : ''}>
      <button aria-expanded={open} onClick={onToggle} className={`grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 rounded-lg px-2 py-3 text-left hover:bg-gray-900 sm:px-3 ${FOCUS}`}>
        <CatIcon cat={cat} />
        <span className="min-w-0">
          <span className="block truncate text-base text-white">{cat.name}</span>
          <span className={`block truncate text-sm ${st.tone || 'text-gray-400'}`}>{sub || plural(cat.txnCount, 'charge')}</span>
        </span>
        <span className="text-right tabular-nums">
          <span className="text-base text-white">{dollars(cat.spentCents)}</span>
          <span className="block text-sm text-gray-400 sm:inline">{has ? ` of ${dollars(avail)}` : ''}</span>
        </span>
        <Chevron open={open} />
        {(has || scale != null) && (
          <span className="col-span-2 col-start-2 mt-2 block">
            {has
              ? <Meter pct={pct} todayPct={null} tone={cat.status === 'over' ? 'over' : cat.status === 'ahead' ? 'ahead' : 'ok'} label={`${cat.name}: ${dollars(cat.spentCents)} of ${dollars(avail)}, ${st.text}`} />
              : <span aria-hidden className="block h-2 rounded-full" style={{ width: `${scale ? Math.max(1, (Math.max(0, cat.spentCents) / scale) * 100) : 0}%`, backgroundColor: look(cat).hue }} />}
            {has && todayPct != null && <span aria-hidden className="relative -mt-2.5 block h-3"><span className="absolute inset-y-0 w-0.5 bg-gray-100" style={{ left: `${todayPct}%` }} /></span>}
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-4 px-3 pb-4 pt-1 sm:pl-15">
          {cat.status === 'over' && cat.limitCents != null && ctx.month >= ctx.today.slice(0, 7) && <Cover key={cat.limitCents} cat={cat} over={-cat.leftCents!} limit={cat.limitCents} ctx={ctx} />}
          <LimitForm key={`${cat.standingCents}|${cat.overrideCents}`} cat={cat} ctx={ctx} />
          <Charges query={`month=${ctx.month}&categoryId=${cat.id}`} categoryId={cat.id} ctx={ctx} />
        </div>
      )}
    </li>
  );
}

/** A row without a limit: money in, or charges that have no category yet. */
export function PlainRow({ cat, name, sub, amount, query, open, onToggle, ctx }: { cat: Slim | null; name: string; sub: string; amount: string; query: string; open: boolean; onToggle: () => void; ctx: RowCtx }) {
  return (
    <li className={open ? 'rounded-lg bg-gray-900' : ''}>
      <button aria-expanded={open} onClick={onToggle} className={`grid w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 rounded-lg px-2 py-3 text-left hover:bg-gray-900 sm:px-3 ${FOCUS}`}>
        <CatIcon cat={cat} />
        <span className="min-w-0"><span className="block truncate text-base text-white">{name}</span><span className="block truncate text-sm text-gray-400">{sub}</span></span>
        <span className="text-base tabular-nums text-white">{amount}</span>
        <Chevron open={open} />
      </button>
      {open && <div className="px-3 pb-4 pt-1 sm:pl-15"><Charges query={`month=${ctx.month}&${query}`} categoryId={cat?.id ?? null} ctx={ctx} /></div>}
    </li>
  );
}

/** Every category with one box, to fill in a whole budget at once. A box saves when you leave it. */
export function LimitList({ cats, only, ctx }: { cats: MonthCat[]; only: boolean; ctx: RowCtx }) {
  return <ul className="divide-y divide-gray-800">{cats.map(c => <LimitBox key={`${c.id}|${only}|${ctx.month}|${c.standingCents}|${c.overrideCents}`} cat={c} only={only} ctx={ctx} />)}</ul>;
}
function LimitBox({ cat, only, ctx }: { cat: MonthCat; only: boolean; ctx: RowCtx }) {
  const was = only ? cat.overrideCents : cat.standingCents, month = only ? ctx.month : `${ctx.month}+`, name = monthOnly(ctx.month);
  const [v, setV] = useState(was == null ? '' : String(was / 100));
  const [err, setErr] = useState('');
  async function save() {
    const c = toCents(v);
    if (c === undefined) return setErr('Enter an amount like 250.');
    if (c === was) return setErr('');
    const e = await saveLimit(cat.id, month, c);
    if (e) return setErr(e);
    ctx.tools.done(only ? (c == null ? `${cat.name} uses its usual limit in ${name}.` : `${cat.name}: ${dollars(c)} for ${name} only.`)
      : c == null ? `${cat.name} has no limit from ${name} on.` : `${cat.name}: ${dollars(c)} a month from ${name} on.`, () => saveLimit(cat.id, month, was));
  }
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_7.5rem] items-center gap-3 px-2 py-2 sm:px-3">
      <CatIcon cat={cat} />
      <span className="min-w-0"><span className="block truncate text-base text-white">{cat.name}</span><span className={`block truncate text-sm ${err ? 'text-red-400' : 'text-gray-400'}`} role={err ? 'alert' : undefined}>{err || `${dollars(cat.spentCents)} spent in ${name}${!only && cat.overrideCents != null ? `, ${dollars(cat.overrideCents)} limit for ${name} only` : ''}`}</span></span>
      <span className="relative"><span aria-hidden className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">$</span>
        <input aria-label={`${cat.name}, limit ${only ? `for ${name} only` : `from ${name} on`}`} inputMode="decimal" placeholder={only && cat.standingCents != null ? String(cat.standingCents / 100) : 'No limit'} value={v} onChange={e => setV(e.target.value)} onBlur={save} onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }} className="input min-h-11 pl-7!" /></span>
    </li>
  );
}
