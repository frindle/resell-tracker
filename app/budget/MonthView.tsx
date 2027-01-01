'use client';

import { useState } from 'react';
import { api, money } from '@/app/books/ui';
import { pace } from '@/lib/budget/month';
import { prevMonth } from '@/lib/budget/dates';
import type { MonthCat, MonthPayload, ViewProps } from '@/lib/budget/types';
import { CategoryRow, LimitList, PlainRow, saveLimit, type RowCtx } from './CategoryRows';
import SpendLine from './SpendLine';
import { CatIcon, dollars, FOCUS, LINK, monthName, monthOnly, PANEL, plural, PRIMARY, QUIET, type Tools } from './look';

type Suggestion = { categoryId: number; name: string; suggestedCents: number; currentCents: number | null };

/** Half a ring: how much of the month's limits is spent, with a mark for today. */
function Gauge({ spent, avail, todayPct }: { spent: number; avail: number; todayPct: number | null }) {
  const pct = avail > 0 ? Math.min(100, Math.max(0, (spent / avail) * 100)) : 100;
  const over = spent > avail, ahead = !over && todayPct != null && pct > todayPct + 10;
  const a = ((todayPct ?? 0) / 100) * Math.PI;
  return (
    <div role="img" aria-label={`${dollars(spent)} spent of ${dollars(avail)} in limits`} className="relative mx-auto max-w-64">
      <svg aria-hidden viewBox="0 0 200 108" className="block w-full" fill="none" strokeWidth={14} strokeLinecap="round">
        <path d="M14 100a86 86 0 0 1 172 0" className="stroke-gray-800" />
        {pct > 0 && <path d="M14 100a86 86 0 0 1 172 0" pathLength={100} strokeDasharray={`${pct} 200`} className={over ? 'stroke-red-500' : ahead ? 'stroke-amber-500' : 'stroke-blue-500'} />}
        {todayPct != null && <path d={`M${100 - 76 * Math.cos(a)} ${100 - 76 * Math.sin(a)}L${100 - 96 * Math.cos(a)} ${100 - 96 * Math.sin(a)}`} strokeWidth={2} className="stroke-gray-100" />}
      </svg>
      <div aria-hidden className="absolute inset-x-0 bottom-0 text-center">
        <p className="text-3xl font-semibold tabular-nums tracking-tight text-white">{dollars(spent)}</p>
        <p className="text-sm text-gray-400">of {dollars(avail)} in limits</p>
      </div>
    </div>
  );
}

function headline(d: MonthPayload, limited: MonthCat[]): string {
  const room = limited.reduce((s, c) => s + Math.max(0, c.leftCents ?? 0), 0);
  const over = limited.reduce((s, c) => s + Math.max(0, -(c.leftCents ?? 0)), 0);
  const n = limited.filter(c => (c.leftCents ?? 0) < 0).length;
  if (!d.isCurrent) return `${dollars(d.income.totalCents)} in, ${dollars(d.spendCents)} out, ${d.leftCents >= 0 ? `${dollars(d.leftCents)} left over` : `${dollars(-d.leftCents)} more spent than taken in`}.`;
  if (limited.length) return room > 0 || over === 0
    ? `${dollars(room)} left in your limits, about ${dollars(d.safePerDayCents ?? 0)} a day.${n === 1 ? ` 1 category is ${dollars(over)} over.` : n ? ` ${n} categories are ${dollars(over)} over in all.` : ''}`
    : `${dollars(over)} over your limits this month.`;
  if (!d.income.totalCents && d.uncategorised.inCount) return `${plural(d.uncategorised.inCount, 'deposit')} ${d.uncategorised.inCount === 1 ? 'has' : 'have'} no category yet, so no money in is counted.`;
  return d.leftCents >= 0 ? `${dollars(d.leftCents)} left this month.` : `${dollars(-d.leftCents)} more spent than taken in this month.`;
}

export default function MonthView({ today, tick, bump, data, tools, go }: ViewProps & { data: MonthPayload; tools: Tools; go: (tab: 'review' | 'setup' | 'transactions') => void }) {
  const [open, setOpen] = useState('');
  const [editing, setEditing] = useState(false);
  const [only, setOnly] = useState(false);
  const [suggest, setSuggest] = useState<Suggestion[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const m = data.month;
  if (!data.hasData) {
    return (
      <div className={`max-w-xl space-y-3 ${PANEL}`}>
        <h2 className="text-lg font-medium text-white">No transactions yet</h2>
        <p className="text-sm text-gray-300">Connect your bank or import a file in Setup, and this page fills in.</p>
        <button onClick={() => go('setup')} className={PRIMARY}>Open Setup</button>
      </div>
    );
  }

  const ctx: RowCtx = { month: m, today, tick, tools, cats: data.categories };
  const toggle = (k: string) => setOpen(o => (o === k ? '' : k));
  const limited = data.categories.filter(c => c.limitCents != null);
  const spentLimited = Math.max(0, limited.reduce((s, c) => s + c.spentCents, 0));
  const avail = Math.max(0, limited.reduce((s, c) => s + (c.availableCents ?? 0), 0));
  const todayPct = data.isCurrent ? (data.dayOfMonth / data.daysInMonth) * 100 : null;
  const p = data.isCurrent ? pace(data.running) : null;
  const un = data.uncategorised;
  const bySort = [...data.categories].sort((a, b) => a.sort - b.sort);
  const groups = new Map<string, MonthCat[]>();
  const idle: MonthCat[] = [];
  for (const c of bySort) {
    if (c.limitCents == null && c.spentCents === 0) { if (!c.archived) idle.push(c); continue; }
    groups.set(c.groupName, [...(groups.get(c.groupName) ?? []), c]);
  }
  // Without limits the bars compare categories, so the largest comes first.
  if (!limited.length) for (const list of groups.values()) list.sort((a, b) => b.spentCents - a.spentCents);
  const scale = limited.length ? null : Math.max(1, ...data.categories.map(c => c.spentCents));
  const row = (c: MonthCat) => <CategoryRow key={c.id} cat={c} open={open === `c${c.id}`} onToggle={() => toggle(`c${c.id}`)} todayPct={todayPct} scale={scale} total={data.spendCents} ctx={ctx} />;

  async function askSuggest() {
    setBusy(true); setErr('');
    const r = await api<{ suggestions: Suggestion[] }>('/api/budget/limits/suggest', 'POST', { apply: false });
    setBusy(false);
    if (r.ok) setSuggest(r.data.suggestions.filter(s => s.currentCents == null)); else setErr(r.data.error ?? 'Could not work out limits. Try again.');
  }
  async function applySuggest(list: Suggestion[]) {
    setBusy(true); setErr('');
    const r = await api<{ applied: number }>('/api/budget/limits/suggest', 'POST', { apply: true });
    setBusy(false);
    if (!r.ok) return setErr(r.data.error ?? 'Could not save the limits. Try again.');
    setSuggest(null);
    tools.done(`Added ${plural(list.length, 'limit')}.`, async () => {
      for (const s of list) { const e = await saveLimit(s.categoryId, `${data!.today.slice(0, 7)}+`, null); if (e) return e; }
      return null;
    });
  }
  async function undoAuto() {
    setBusy(true); setErr('');
    const r = await api('/api/budget/assign/undo-auto', 'POST', {});
    setBusy(false);
    if (r.ok) bump(); else setErr(r.data.error ?? 'Could not undo. Try again.');
  }

  const todo = (text: string, onClick: () => void) => (
    <button key={text} onClick={onClick} className={`flex min-h-11 w-full items-center gap-3 rounded-md px-2 text-left text-sm text-white hover:bg-gray-800 ${FOCUS}`}>
      <CatIcon cat={null} small /><span className="flex-1">{text}</span>
      <svg aria-hidden viewBox="0 0 24 24" className="size-4 text-gray-500" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"><path d="m9 6 6 6-6 6" /></svg>
    </button>
  );
  const fig = (label: string, v: number) => <div><dt className="text-sm text-gray-400">{label}</dt><dd className="text-lg font-medium tabular-nums text-white">{v < 0 ? '−' : ''}{dollars(Math.abs(v))}</dd></div>;

  const suggestBox = suggest && (
    <div className="space-y-3 border-t border-gray-800 pt-4">
      {suggest.length ? (
        <>
          <p className="text-sm text-gray-300">What you usually spend, rounded up. You can change any of them later.</p>
          <ul className="max-h-72 space-y-2 overflow-y-auto">
            {suggest.map(s => <li key={s.categoryId} className="flex justify-between gap-3 text-sm"><span className="min-w-0 truncate text-gray-100">{s.name}</span><span className="tabular-nums text-white">{dollars(s.suggestedCents)}</span></li>)}
          </ul>
          <div className="flex items-center gap-4"><button disabled={busy} onClick={() => applySuggest(suggest)} className={PRIMARY}>Add {plural(suggest.length, 'limit')}</button><button onClick={() => setSuggest(null)} className={`min-h-11 ${LINK}`}>Not now</button></div>
        </>
      ) : (
        <div className="space-y-2 text-sm text-gray-300">
          <p>Nothing to suggest yet. Suggestions come from sorted charges over at least two full months, for categories with no limit.</p>
          {un.outCount > 0 && <button onClick={() => go('review')} className={PRIMARY}>Sort charges</button>}
        </div>
      )}
    </div>
  );

  return (
    <div className="grid gap-6 lg:grid-cols-[22rem_minmax(0,1fr)] lg:gap-10">
      <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
        <section aria-label={`${monthName(m)} so far`} className={`space-y-5 ${PANEL}`}>
          {limited.length ? <Gauge spent={spentLimited} avail={avail} todayPct={todayPct} /> : (
            <div>
              <p className="text-sm text-gray-400">Spent {data.isCurrent ? 'so far' : ''} in {monthOnly(m)}</p>
              <p className="text-4xl font-semibold tabular-nums tracking-tight text-white">{dollars(data.spendCents)}</p>
            </div>
          )}
          <div className="space-y-1">
            <p className="text-base text-white">{headline(data, limited)}</p>
            {p && <p className="text-sm text-gray-300">{Math.abs(p.vsLastCents) < 100 ? 'About the same as at this point last month.' : `${dollars(Math.abs(p.vsLastCents))} ${p.vsLastCents < 0 ? 'less' : 'more'} than at this point last month.`} At this pace the month ends near {dollars(p.endCents)}.</p>}
          </div>
          {!limited.length && !suggest && (
            <div className="space-y-3">
              <p className="text-sm text-gray-300">You have no limits yet. With limits, this page shows what is left and warns you early.</p>
              <div className="flex flex-wrap gap-3">
                <button disabled={busy} onClick={askSuggest} className={PRIMARY}>Suggest limits</button>
                <button onClick={() => setEditing(true)} className={QUIET}>Set my own</button>
              </div>
            </div>
          )}
          {suggestBox}
          {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
          <SpendLine running={data.running} days={data.daysInMonth} now={monthOnly(m)} last={monthOnly(prevMonth(m))} />
          <dl className="grid grid-cols-3 gap-3 border-t border-gray-800 pt-4">{fig('Money in', data.income.totalCents)}{fig('Spent', data.spendCents)}{fig('Left', data.leftCents)}</dl>
        </section>
        {(un.outCount > 0 || un.inCount > 0 || !!data.unreviewed) && (
          <section aria-label="Needs you" className="rounded-xl border border-gray-800 p-2">
            {un.outCount > 0 && todo(`${plural(un.outCount, 'charge')} ${un.outCount === 1 ? 'needs' : 'need'} a category`, () => go('review'))}
            {un.inCount > 0 && todo(`${plural(un.inCount, 'deposit')} (${dollars(un.inCents)}) ${un.inCount === 1 ? 'needs' : 'need'} a category`, () => go('review'))}
            {!!data.unreviewed && todo(`${plural(data.unreviewed, 'charge')} not counted until ${data.unreviewed === 1 ? 'it has' : 'they have'} a category`, () => go('transactions'))}
          </section>
        )}
      </div>

      <div className="min-w-0 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-medium text-white">{editing ? 'Limits' : 'Categories'}</h2>
          <div className="flex gap-3">
            {editing && !suggest && limited.length > 0 && <button disabled={busy} onClick={askSuggest} className={QUIET}>Fill the empty ones</button>}
            <button onClick={() => setEditing(!editing)} className={editing ? PRIMARY : QUIET}>{editing ? 'Done' : 'Edit limits'}</button>
          </div>
        </div>
        {editing ? (
          <>
            <div role="group" aria-label="Which months a limit is for" className="flex w-fit rounded-md border border-gray-700 p-0.5">
              {[false, true].map(o => <button key={String(o)} aria-pressed={only === o} onClick={() => setOnly(o)} className={`min-h-10 rounded px-3 text-sm ${FOCUS} ${only === o ? 'bg-gray-700 text-white' : 'text-gray-300 hover:text-white'}`}>{o ? `Only ${monthOnly(data.month)}` : `From ${monthOnly(data.month)} on`}</button>)}
            </div>
            <p className="text-sm text-gray-300">All limits together: {dollars(data.categories.reduce((s, c) => s + ((only ? c.limitCents : c.standingCents) ?? 0), 0))} {only ? `in ${monthOnly(data.month)}` : 'a month'}. A box saves when you leave it.</p>
            <LimitList cats={bySort.filter(c => !c.archived)} only={only} ctx={ctx} />
          </>
        ) : (
          <>
            {(un.outCount > 0 || un.inCount > 0) && (
              <ul><PlainRow cat={null} name="No category yet" sub={[un.outCount && plural(un.outCount, 'charge'), un.inCount && plural(un.inCount, 'deposit')].filter(Boolean).join(', ')} amount={un.outCents ? dollars(un.outCents) : `+${dollars(un.inCents)}`} query="uncategorised=1" open={open === 'un'} onToggle={() => toggle('un')} ctx={ctx} /></ul>
            )}
            {[...groups].map(([g, list]) => (
              <section key={g}>
                <h3 className="flex justify-between border-b border-gray-800 px-2 pb-2 text-sm text-gray-400 sm:px-3"><span>{g}</span><span className="pr-8 tabular-nums">{dollars(list.reduce((s, c) => s + c.spentCents, 0))}</span></h3>
                <ul className="pt-1">{list.map(row)}</ul>
              </section>
            ))}
            {!groups.size && !un.outCount && <p className="text-sm text-gray-400">No spending in {monthName(m)}.</p>}
            {data.income.categories.length > 0 && (
              <section>
                <h3 className="flex justify-between border-b border-gray-800 px-2 pb-2 text-sm text-gray-400 sm:px-3"><span>Money in</span><span className="pr-8 tabular-nums">{dollars(data.income.totalCents)}</span></h3>
                <ul className="pt-1">{data.income.categories.map(c => <PlainRow key={c.id} cat={c} name={c.name} sub={c.groupName} amount={`+${dollars(c.amountCents)}`} query={`categoryId=${c.id}`} open={open === `i${c.id}`} onToggle={() => toggle(`i${c.id}`)} ctx={ctx} />)}</ul>
              </section>
            )}
            {idle.length > 0 && (
              <details>
                <summary className={`flex min-h-11 cursor-pointer items-center px-3 ${LINK}`}>{plural(idle.length, 'category', 'categories')} with nothing spent</summary>
                <ul>{idle.map(row)}</ul>
              </details>
            )}
          </>
        )}
        <details className="border-t border-gray-800 pt-2 text-sm text-gray-300">
          <summary className={`flex min-h-11 cursor-pointer items-center px-3 text-gray-400! ${LINK}`}>How this month is counted</summary>
          <div className="space-y-2 px-3 pb-2">
            <p>{data.mode === 'links' ? 'Counting only charges you marked personal (books on).' : 'Counting every charge on these accounts (books off).'}</p>
            {data.excludedCents !== 0 && <p>Set aside, not counted (transfers, card payments, business): {dollars(Math.abs(data.excludedCents))}</p>}
            {data.pending.count > 0 && <p>Pending, not counted yet: {data.pending.count}</p>}
            {data.autoSortedCount > 0 && <p>Auto-sorted {plural(data.autoSortedCount, 'charge')}. <button disabled={busy} onClick={undoAuto} className={`min-h-11 ${LINK}`}>Undo auto-sort</button></p>}
            {data.reselling && (
              <div>
                <p>Reselling this month (from your books, not added to the totals above):</p>
                <ul className="tabular-nums">
                  {data.reselling.byBusiness.map(b => <li key={b.business}>{b.business.charAt(0).toUpperCase() + b.business.slice(1)} profit {money(b.profitCents)}</li>)}
                  <li>Owner draws {money(data.reselling.drawsCents)}</li>
                  <li>Owner contributions {money(data.reselling.contributionsCents)}</li>
                </ul>
              </div>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
