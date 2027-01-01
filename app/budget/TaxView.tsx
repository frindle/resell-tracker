'use client';

import { useEffect, useState } from 'react';
import { api } from '@/app/books/ui';
import { parseCsvText } from '@/lib/budget/csv';
import { readClosedLots, readOpenLots } from '@/lib/budget/taxSales';
import type { FilingStatus, TaxInput } from '@/lib/budget/tax';
import type { BrokerAccount, Source } from '@/lib/budget/taxBrokers';
import type { TaxView as View } from '@/lib/budget/taxService';
import type { ViewProps } from '@/lib/budget/types';
import { dollars, LINK, PANEL, plural, PRIMARY, QUIET, shortDay, toCents } from './look';

const STATUS: [FilingStatus, string][] = [['single', 'Single'], ['joint', 'Married, filing together'], ['separate', 'Married, filing separately'], ['head', 'Head of household']];
type PayForm = { name: string; date: string; wages: string; withheld: string; state: string };
type SaleForm = { name: string; short: string; long: string; asOf: string; note?: string };
type Form = { status: FilingStatus; statePct: string; itemized: string; credits: string; last: string; lastHigh: boolean; interest: string; dividends: string; qualified: string; paid: string; pay: PayForm[]; sales: SaleForm[] };

const text = (c: number | null) => (c ? String(c / 100) : '');
/** Gains can be losses, so a leading minus is allowed here. */
const signed = (s: string) => { const neg = /^\s*[-−]/.test(s), c = toCents(s.replace(/^\s*[-−]/, '')); return c && neg ? -c : c; };
const toForm = (i: TaxInput): Form => ({
  status: i.status, statePct: i.statePct ? String(i.statePct) : '', itemized: text(i.itemizedCents), credits: text(i.creditsCents), last: i.lastYearTaxCents == null ? '' : String(i.lastYearTaxCents / 100), lastHigh: i.lastYearHigh,
  interest: text(i.interestCents), dividends: text(i.dividendsCents), qualified: text(i.qualifiedCents), paid: text(i.paidCents),
  pay: i.pay.map(p => ({ name: p.name, date: p.date, wages: text(p.wagesCents), withheld: text(p.withheldCents), state: text(p.stateWithheldCents) })),
  sales: i.sales.map(s => ({ name: s.name, short: text(s.shortCents), long: text(s.longCents), asOf: s.asOf })),
});

function Box({ label, value, set, hint, type = 'text' }: { label: string; value: string; set: (v: string) => void; hint?: string; type?: 'text' | 'date' }) {
  return (
    <label className="block text-sm text-gray-300">{label}
      <input type={type} inputMode={type === 'text' ? 'decimal' : undefined} value={value} onChange={e => set(e.target.value)} className="input mt-1 min-h-11" />
      {hint && <span className="mt-1 block text-xs text-gray-400">{hint}</span>}
    </label>
  );
}

const BROKERS = '/api/budget/tax/brokers';
const SOURCE: Record<Source, { name: string; how: string; secret: string }> = {
  snaptrade: { name: 'SnapTrade', how: 'Connect your brokerages at SnapTrade, then paste your Personal API key here.', secret: 'Consumer key' },
  plaid: { name: 'Plaid', how: 'For brokerages SnapTrade does not have. Paste your Plaid client ID and Production secret, then sign in to each brokerage here.', secret: 'Production secret' },
  mcp: { name: 'your brokerage itself', how: 'Some brokerages offer a read-only connection for AI apps (MCP). This page can use it as a plain data feed, with no AI involved. Enter its address and sign in on their site.', secret: '' },
};
const SHOWN = 10;

type PlaidWindow = { Plaid?: { create: (o: { token: string; onSuccess: (publicToken: string, meta: { institution?: { name?: string } | null }) => void; onExit: () => void }) => { open: () => void } } };
/** Plaid's own sign-in window. It has to come from their site, so it is only loaded when someone chooses to sign in. */
function plaidScript(): Promise<void> {
  if ((window as PlaidWindow).Plaid) return Promise.resolve();
  return new Promise((ok, bad) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    s.onload = () => ok(); s.onerror = () => { s.remove(); bad(new Error('script')); };
    document.head.append(s);
  });
}

/** The tax lots of one account: what the brokerage sent, and a place to add the rest. */
function Lots({ a, today, busy, save }: { a: BrokerAccount; today: string; busy: boolean; save: (day: string, rows: unknown[]) => Promise<boolean> }) {
  const [day, setDay] = useState(today);
  const [list, setList] = useState('');
  const [note, setNote] = useState('');
  if (!a.lots) return null;
  const { positions, known, off, lists } = a.lots;
  async function add() {
    const { rows, unread } = readOpenLots(parseCsvText(list));
    if (!rows.length || unread) return setNote(`${rows.length ? `${plural(unread, 'line')} could not be read` : 'No lots found'}. Each line needs a symbol, purchase date, shares and total cost, with no comma inside a number. Nothing was saved.`);
    if (await save(day, rows)) { setList(''); setNote(`${plural(rows.length, 'lot')} saved.`); } else setNote('Not saved. The reason is at the end of this section.');
  }
  return (
    <details className="ml-8 text-sm text-gray-300">
      <summary className="min-h-11 cursor-pointer py-3">Tax lots: known for {known} of {plural(positions, 'position')}{off.length > 0 && <span className="text-amber-300">, {off.length} not matching</span>}</summary>
      <div className="space-y-3 pb-3">
        {off.length > 0 && <p className="text-amber-300">These lots do not add up to the shares or cost your brokerage reports, so they are not used: {off.slice(0, SHOWN).join(', ')}{off.length > SHOWN && ` and ${off.length - SHOWN} more`}. Check the date, shares and cost.</p>}
        {lists.length > 0 && (
          <ul>{lists.map(l => (
            <li key={l.day} className="flex flex-wrap items-center gap-x-4">{plural(l.count, 'lot')} added for {shortDay(l.day, today)}
              <button disabled={busy} onClick={() => { if (confirm(`Remove the lots added for ${shortDay(l.day, today)}?`)) void save(l.day, []); }} className={`${LINK} min-h-11`}>Remove</button>
            </li>
          ))}</ul>
        )}
        <Box type="date" label="Lots held at the end of" value={day} set={setDay} />
        <label className="block">Lots, one per line: symbol, purchase date, shares, total cost
          <textarea value={list} onChange={e => setList(e.target.value)} rows={5} placeholder="ABC, 2025-03-14, 10, 1500.00" className="input mt-1 font-mono" />
        </label>
        <label className="block">Or pick your brokerage&apos;s lots file (CSV)
          <input type="file" accept=".csv,text/csv,text/plain" onChange={async e => { const file = e.target.files?.[0]; if (file) setList(await file.text()); }} className="mt-1 block min-h-11 py-2" />
        </label>
        <p className="text-xs text-gray-400">Saving a symbol again for the same date replaces its lots. Other symbols stay.</p>
        <button disabled={busy || !list.trim() || !day} onClick={() => void add()} className={PRIMARY}>Save lots</button>
        {note && <p role="status">{note}</p>}
      </div>
    </details>
  );
}

/** One link: read once a day when this tab is opened, and counted without typing anything. */
function Brokers({ source, view, today, onView }: { source: Source; view: View; today: string; onView: (v: View) => void }) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [offers, setOffers] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const b = view.brokers.find(x => x.source === source), about = SOURCE[source], stale = !!b && b.asOf < today;

  async function run(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body: object = {}, url = BROKERS) {
    setBusy(true);
    const r = await api<View>(url, method, method === 'DELETE' ? undefined : { source, ...body });
    setBusy(false);
    if (!r.ok) { setErr(r.data.error ?? 'That did not work. Try again.'); return false; }
    setErr(''); setId(''); setSecret(''); onView(r.data);
    return true;
  }
  useEffect(() => {
    if (!stale) return;
    let live = true;
    api<View>(BROKERS, 'POST', { source }).then(r => { if (!live) return; if (r.ok) onView(r.data); else setErr(r.data.error ?? 'Could not read your accounts. Try again later.'); });
    return () => { live = false; };
  }, [stale, source, onView]);

  async function signIn(login?: string) {
    setBusy(true); setErr('');
    const r = await api<{ linkToken: string }>(`${BROKERS}/plaid`, 'POST', { login });
    const ready = r.ok && await plaidScript().then(() => true, () => false);
    setBusy(false);
    if (!r.ok || !ready) return setErr(r.data.error ?? 'The Plaid window could not load. Turn off any blocker for this page and try again.');
    (window as PlaidWindow).Plaid!.create({
      token: r.data.linkToken, onExit: () => {},
      onSuccess: (publicToken, meta) => void run('PUT', login ? {} : { publicToken, name: meta.institution?.name ?? '' }, `${BROKERS}/plaid`),
    }).open();
  }

  async function signInThere(url?: string) {
    setBusy(true); setErr('');
    const r = await api<{ go: string }>(`${BROKERS}/mcp`, 'POST', { url });
    if (r.ok) return location.assign(r.data.go);
    setBusy(false); setErr(r.data.error ?? 'That did not work. Try again.');
  }

  async function describe() {
    setBusy(true);
    const r = await api<{ offers: unknown }>(`${BROKERS}/mcp`, 'PUT');
    setBusy(false);
    if (r.ok) { setOffers(JSON.stringify(r.data.offers, null, 1)); setErr(''); } else setErr(r.data.error ?? 'That did not work. Try again.');
  }

  const unsure = b?.accounts.filter(a => a.taxable).flatMap(a => a.unsure.map(u => ({ ...u, account: a.name }))) ?? [];
  return (
    <section className={`space-y-4 ${PANEL}`}>
      <h2 className="text-base font-semibold text-white">Linked through {about.name}</h2>
      {!b && source === 'mcp' && (
        <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (id.trim()) void signInThere(id.trim()); }}>
          <p className="text-sm text-gray-300">{about.how}</p>
          <label className="block text-sm text-gray-300">Connection address<input type="url" value={id} onChange={e => setId(e.target.value)} placeholder="https://example.com/mcp" autoComplete="off" className="input mt-1 min-h-11" /></label>
          <button disabled={busy || !id.trim()} className={PRIMARY}>{busy ? 'Opening...' : 'Sign in'}</button>
        </form>
      )}
      {!b && source !== 'mcp' && (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={e => { e.preventDefault(); if (id.trim() && secret.trim()) void run('POST', { clientId: id, consumerKey: secret }); }}>
          <p className="text-sm text-gray-300 sm:col-span-2">{about.how} The key is stored encrypted and only used to read.</p>
          <label className="block text-sm text-gray-300">Client ID<input value={id} onChange={e => setId(e.target.value)} autoComplete="off" className="input mt-1 min-h-11" /></label>
          <label className="block text-sm text-gray-300">{about.secret}<input type="password" value={secret} onChange={e => setSecret(e.target.value)} autoComplete="off" className="input mt-1 min-h-11" /></label>
          <button disabled={busy || !id.trim() || !secret.trim()} className={`justify-self-start ${PRIMARY}`}>{busy ? 'Linking...' : 'Link'}</button>
        </form>
      )}
      {b && (
        <>
          <p className="text-sm text-gray-300">{busy || (stale && !err) ? 'Reading your accounts...' : `Last read ${shortDay(b.asOf, today)}.`} These {view.year} figures are already in the estimate, so do not add them again below.</p>
          {!b.accounts.length && <p className="text-sm text-gray-300">No investment accounts yet. {source === 'plaid' ? 'Add a brokerage to start.' : source === 'mcp' ? 'The sign-in works. Choose Read again. If nothing shows up, this page does not know how this brokerage names its fields: choose Show field names.' : 'Connect one at SnapTrade, then choose Read again.'}</p>}
          {b.accounts.map(a => (
            <div key={a.id} className="border-t border-gray-800 pt-3">
              <label className="flex min-h-11 items-start gap-3 text-sm text-gray-300">
                <input type="checkbox" checked={a.taxable} disabled={busy} onChange={e => run('PATCH', { id: a.id, taxable: e.target.checked })} className="mt-0.5 size-5" />
                <span><span className="text-white">{a.name}</span><br />{a.taxable ? `Short-term ${dollars(a.shortCents)}, long-term ${dollars(a.longCents)}, dividends ${dollars(a.dividendsCents)}, interest ${dollars(a.interestCents)}` : 'Not counted. Leave retirement accounts unticked.'}</span>
              </label>
              {a.taxable && <Lots a={a} today={today} busy={busy} save={(day, rows) => run('PUT', { id: a.id, day, rows })} />}
            </div>
          ))}
          {unsure.length > 0 && (
            <div className="border-t border-gray-800 pt-3 text-sm text-gray-300">
              <p className="text-amber-300">{plural(unsure.length, 'sale')} not counted, because what you paid is not certain. Add the tax lots above, or add the gain below.</p>
              <ul className="mt-2 space-y-1">{unsure.slice(0, SHOWN).map((u, n) => <li key={n}>{shortDay(u.day, today)}: {u.symbol}, {dollars(u.proceedsCents)}, {u.account}</li>)}</ul>
              {unsure.length > SHOWN && <p className="mt-1">And {unsure.length - SHOWN} more.</p>}
            </div>
          )}
          <p className="text-xs text-gray-400">{source === 'mcp' ? 'Gains are your brokerage\'s own figures, after wash sales inside each account. Interest and fund gain payouts are not in them, so add those below.' : 'Gains come from your tax lots and from what your brokerage says the shares you still hold cost, so it does not matter which ones it sells.'} Dividends are taxed here at the full rate, so the estimate can be a little high.</p>
          {source === 'plaid' && (
            <ul className="space-y-1 border-t border-gray-800 pt-3 text-sm text-gray-300">
              {b.logins.map(l => <li key={l.id} className="flex flex-wrap items-center gap-x-4">{l.name}<button disabled={busy} onClick={() => signIn(l.id)} className={`${LINK} min-h-11`}>Sign in again</button></li>)}
              <li><button disabled={busy} onClick={() => signIn()} className={PRIMARY}>Add a brokerage</button> <span className="text-xs text-gray-400">Plaid&apos;s free plan allows 10 logins in all.</span></li>
            </ul>
          )}
          {offers && <label className="block text-sm text-gray-300">How your brokerage describes its data. It should hold no account details, but look before you share it.<textarea readOnly value={offers} rows={8} onFocus={e => e.target.select()} className="input mt-1 font-mono" /></label>}
          <div className="flex flex-wrap gap-4">
            {source === 'mcp' && <button disabled={busy} onClick={() => void describe()} className={QUIET}>Show field names</button>}
            {source === 'mcp' && <button disabled={busy} onClick={() => void signInThere()} className={QUIET}>Sign in again</button>}
            <button disabled={busy} onClick={() => run('POST')} className={QUIET}>Read again</button>
            <button disabled={busy} onClick={() => { if (confirm(`Unlink ${about.name}? ${source === 'mcp' ? '' : "What your shares cost at the start of the year and any tax lots you added are forgotten, so this year's gains may not work out again."}${source === 'plaid' ? ' Adding the logins again counts toward the 10.' : ''}`)) void run('DELETE', {}, `${BROKERS}?source=${source}`); }} className={`${LINK} min-h-11`}>Unlink</button>
          </div>
        </>
      )}
      {err && <p role="alert" className="text-sm text-red-400">{err}</p>}
    </section>
  );
}

export default function TaxView({ today, tick }: ViewProps) {
  const [view, setView] = useState<View | null>(null);
  const [f, setF] = useState<Form | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api<View>('/api/budget/tax').then(r => {
      if (!live) return;
      if (!r.ok) return setErr(r.data.error ?? 'Could not load the tax estimate. Try again in a moment.');
      setView(r.data); setF(old => old ?? toForm(r.data.input)); setErr(''); // never over what is being typed
    });
    return () => { live = false; };
  }, [tick]);

  if (!view || !f) return <p className="text-sm text-gray-400">{err || 'Loading...'}</p>;
  const put = (p: Partial<Form>) => { setF({ ...f, ...p }); setMsg(''); };
  const putPay = (n: number, p: Partial<PayForm>) => put({ pay: f.pay.map((x, i) => (i === n ? { ...x, ...p } : x)) });
  const putSale = (n: number, p: Partial<SaleForm>) => put({ sales: f.sales.map((x, i) => (i === n ? { ...x, ...p } : x)) });

  async function save() {
    const g = f!, bad: string[] = [];
    const num = (s: string, name: string, read: typeof toCents = toCents) => { const c = read(s); if (c === undefined) bad.push(name); return c ?? 0; };
    const pct = Number(g.statePct || 0);
    const body = {
      status: g.status, statePct: pct, itemizedCents: num(g.itemized, 'itemized deductions'), creditsCents: num(g.credits, 'credits'), lastYearTaxCents: g.last.trim() ? num(g.last, "last year's tax") : null, lastYearHigh: g.lastHigh,
      interestCents: num(g.interest, 'interest'), dividendsCents: num(g.dividends, 'dividends'), qualifiedCents: num(g.qualified, 'qualified dividends'), paidCents: num(g.paid, 'payments sent'),
      pay: g.pay.map(p => ({ name: p.name, date: p.date, wagesCents: num(p.wages, 'wages'), withheldCents: num(p.withheld, 'tax withheld'), stateWithheldCents: num(p.state, 'state tax withheld') })),
      sales: g.sales.map(s => ({ name: s.name, asOf: s.asOf, shortCents: num(s.short, 'short-term gains', signed), longCents: num(s.long, 'long-term gains', signed) })),
    };
    if (bad.length || Number.isNaN(pct)) return setErr(`Enter an amount like 250 or 250.50 for ${bad[0] ?? 'the state rate'}.`);
    setBusy(true);
    const r = await api<View>('/api/budget/tax', 'PUT', body);
    setBusy(false);
    if (!r.ok) return setErr(r.data.error ?? 'Could not save. Try again.');
    setErr(''); setMsg('Saved.'); setView(r.data);
  }

  async function upload(n: number, file: File | undefined) {
    if (!file) return;
    const r = readClosedLots(parseCsvText(await file.text()), view!.year);
    if (!r) return setErr('That file has no sale dates and gains. Download the closed lots or realized gains file, as CSV.');
    setErr('');
    putSale(n, {
      short: String(r.shortCents / 100), long: String(r.longCents / 100), asOf: today,
      note: [`${plural(r.rows, 'sale')} read.`, r.otherYears > 0 && `${plural(r.otherYears, 'sale')} from another year left out.`, r.unread > 0 && `${plural(r.unread, 'sale')} could not be read and ${r.unread === 1 ? 'is' : 'are'} missing from these totals. Add ${r.unread === 1 ? 'it' : 'them'} by hand.`].filter(Boolean).join(' '),
    });
  }

  const e = view.estimate, started = today >= `${view.year}-01-01`;
  const lines: [string, number][] = e ? [
    ['Income tax', e.incomeTaxCents], ['Self-employment tax', e.selfEmploymentCents], ...(e.highIncomeCents ? [['High-income taxes', e.highIncomeCents] as [string, number]] : []),
    ['Withheld from pay', -e.year.withheldCents], ['Payments already sent', -view.input.paidCents],
  ] : [];
  return (
    <div className="max-w-3xl space-y-5">
      <section className={`space-y-3 ${PANEL}`}>
        <h2 className="text-base font-semibold text-white">{view.year} tax estimate</h2>
        {!started && <p className="text-sm text-gray-300">This starts on January 1, {view.year}. Only {view.year} pay, sales and business profit count. You can fill in the form now.</p>}
        {started && !e && <p className="text-sm text-gray-300">Choose your filing status below and save to see the estimate.</p>}
        {e && (
          <>
            {e.next && <p className="text-2xl font-semibold text-white">{e.next.cents ? `Pay ${dollars(e.next.cents)} by ${shortDay(e.next.due, today)}` : `Nothing to pay by ${shortDay(e.next.due, today)}`}</p>}
            <p className="text-sm text-gray-300">Set aside {dollars(e.leftCents)} in all for federal tax this year. That is if the rest of the year goes like the first {plural(e.days, 'day')}.{e.days < 60 && ' It is early, so this will move a lot.'}</p>
            <table className="w-full text-sm text-gray-200"><tbody>
              {lines.map(([k, c]) => <tr key={k} className="border-t border-gray-800"><td className="py-2">{k}</td><td className="py-2 text-right tabular-nums">{dollars(c)}</td></tr>)}
              <tr className="border-t border-gray-700 font-medium text-white"><td className="py-2">Left to cover</td><td className="py-2 text-right tabular-nums">{dollars(e.leftCents)}</td></tr>
              {view.input.statePct > 0 && <tr className="border-t border-gray-800"><td className="py-2">State tax, after withholding</td><td className="py-2 text-right tabular-nums">{dollars(Math.max(0, e.stateCents - e.stateWithheldCents))}</td></tr>}
            </tbody></table>
            <p className="text-xs text-gray-400">For the full year: pay {dollars(e.year.wagesCents)}, business profit {dollars(e.year.businessCents)}, sales {dollars(e.year.gainsCents)}, interest and dividends {dollars(e.year.otherCents)}. Taxable {dollars(e.year.taxableCents)}.</p>
          </>
        )}
        <p className="text-xs text-gray-400">Business profit so far, from Books: reselling {dollars(view.business.resellCents)}, Darkbloom {dollars(view.business.darkbloomCents)}. This is an estimate, not tax advice. It leaves out the alternative minimum tax.</p>
      </section>

      <section className={`space-y-4 ${PANEL}`}>
        <h2 className="text-base font-semibold text-white">Pay</h2>
        <p className="text-sm text-gray-300">Use the year-to-date totals on your newest pay stub, one line per job.</p>
        {f.pay.map((p, n) => (
          <div key={n} className="grid gap-3 border-t border-gray-800 pt-4 sm:grid-cols-3">
            <Box label="Employer" value={p.name} set={v => putPay(n, { name: v })} />
            <Box label="Pay date" type="date" value={p.date} set={v => putPay(n, { date: v })} />
            <Box label="Federal taxable wages" value={p.wages} set={v => putPay(n, { wages: v })} />
            <Box label="Federal tax withheld" value={p.withheld} set={v => putPay(n, { withheld: v })} />
            <Box label="State tax withheld" value={p.state} set={v => putPay(n, { state: v })} />
            <button onClick={() => put({ pay: f.pay.filter((_, i) => i !== n) })} className={`self-end justify-self-start ${LINK} min-h-11`}>Remove</button>
          </div>
        ))}
        <button onClick={() => put({ pay: [...f.pay, { name: '', date: today, wages: '', withheld: '', state: '' }] })} className={QUIET}>Add a job</button>
      </section>

      <Brokers source="snaptrade" view={view} today={today} onView={setView} />
      <Brokers source="plaid" view={view} today={today} onView={setView} />
      <Brokers source="mcp" view={view} today={today} onView={setView} />

      <section className={`space-y-4 ${PANEL}`}>
        <h2 className="text-base font-semibold text-white">Other investment sales</h2>
        <p className="text-sm text-gray-300">For brokerages that are not linked, {view.year} sales only, one line each. Upload its closed lots or realized gains file, or type the totals. The file is read here and not kept.</p>
        {f.sales.map((s, n) => (
          <div key={n} className="grid gap-3 border-t border-gray-800 pt-4 sm:grid-cols-3">
            <Box label="Brokerage" value={s.name} set={v => putSale(n, { name: v })} />
            <Box label="Short-term gain or loss" value={s.short} set={v => putSale(n, { short: v, asOf: today })} />
            <Box label="Long-term gain or loss" value={s.long} set={v => putSale(n, { long: v, asOf: today })} />
            <label className="text-sm text-gray-300 sm:col-span-2">Closed lots file (CSV)
              <input type="file" accept=".csv,text/csv" onChange={ev => upload(n, ev.target.files?.[0])} className="mt-1 block min-h-11 text-sm text-gray-300" /></label>
            <button onClick={() => put({ sales: f.sales.filter((_, i) => i !== n) })} className={`self-end justify-self-start ${LINK} min-h-11`}>Remove</button>
            <p className="text-xs text-gray-400 sm:col-span-3">{s.note ?? `Last changed ${shortDay(s.asOf, today)}.`}</p>
          </div>
        ))}
        <button onClick={() => put({ sales: [...f.sales, { name: '', short: '', long: '', asOf: today }] })} className={QUIET}>Add a brokerage</button>
        <div className="grid gap-3 border-t border-gray-800 pt-4 sm:grid-cols-3">
          <Box label="Interest so far" value={f.interest} set={v => put({ interest: v })} />
          <Box label="Dividends so far" value={f.dividends} set={v => put({ dividends: v })} />
          <Box label="Qualified part of dividends" value={f.qualified} set={v => put({ qualified: v })} />
        </div>
      </section>

      <section className={`space-y-4 ${PANEL}`}>
        <h2 className="text-base font-semibold text-white">You</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-sm text-gray-300">Filing status
            <select value={f.status} onChange={ev => put({ status: ev.target.value as FilingStatus })} className="input mt-1 min-h-11">{STATUS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
          <Box label="State tax rate (%)" value={f.statePct} set={v => put({ statePct: v })} hint="Leave empty if your state has no income tax." />
          <Box label="Paid toward this year's tax" value={f.paid} set={v => put({ paid: v })} hint={`Only payments marked for ${view.year}.`} />
          <Box label={`Total tax on your ${view.year - 1} return`} value={f.last} set={v => put({ last: v })} hint="Add it once you have filed. It can lower the payments." />
          <Box label="Itemized deductions" value={f.itemized} set={v => put({ itemized: v })} hint="Only if above the standard deduction." />
          <Box label="Tax credits" value={f.credits} set={v => put({ credits: v })} />
        </div>
        <label className="flex min-h-11 items-center gap-3 text-sm text-gray-300"><input type="checkbox" checked={f.lastHigh} onChange={ev => put({ lastHigh: ev.target.checked })} className="size-5" />My {view.year - 1} income was over $150,000 ($75,000 if married filing separately)</label>
      </section>

      <div className="flex items-center gap-4">
        <button disabled={busy} onClick={save} className={PRIMARY}>Save</button>
        {err ? <p role="alert" className="text-sm text-red-400">{err}</p> : msg && <p role="status" className="text-sm text-gray-300">{msg}</p>}
      </div>
    </div>
  );
}
