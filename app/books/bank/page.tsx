'use client';

import { useCallback, useEffect, useState } from 'react';
import SplitEditor from './SplitEditor';
import { BooksShell, Off, Table, api, money } from '../ui';
import { merchantKey } from '@/lib/books/match';
import { tieBlockShown } from '@/lib/books/cardTies';
import Shortfalls from './Shortfalls';
import Payees from './Payees';
import Merchants, { type MerchantGroup } from './Merchants';
import RowActions from './RowActions';
import NeedsLook from './NeedsLook';
import Review from './Review';
import DarkbloomCostForm from './DarkbloomCostForm';
import TxnStatus, { dayText } from './TxnStatus';
import AmazonPayments from './AmazonPayments';
import CardTies, { type TieData } from './CardTies';
import { isOpenTxn, type Txn } from './txnTypes';

type Acct = {
  id: number; name: string; bankName?: string; orgName: string | null; kind: string; last4: string | null; provider: string;
  creditCardId: number | null; ledgerAccountId: number | null; business?: string | null; balanceCents: number | null; balanceDate: string | null; hidden: boolean; interestMode?: string | null; interestEffective?: { mode: string; source: string };
  personal?: boolean; closedOn?: string | null; leftoverCents?: number | null; leftoverMessage?: string | null; postCloseRows?: number; lastPostedDate?: string | null;
  counts: Record<string, number>;
};
type FeedError = {
  code: string; msg: string; connId: string | null; accountId: string | null;
  detail: { lastCleanBalanceDate: string | null; newestPostedDate: string | null; balanceDate: string | null; unaccountedCents: number | null; unaccountedSince: string | null } | null;
  help: { code: string; who: string; meaning: string; action: string; since: string | null; days: number | null; link: { url: string; label: string } | null };
};
type Overview = {
  encryptionConfigured: boolean;
  connection: { id: number; lastSyncAt: string | null; lastError: string | null; errors: FeedError[]; recent: { code: string; who: string; meaning: string; from: string; to: string }[] } | null;
  accounts: Acct[]; cards: { id: number; name: string; last4: string | null; closedOn?: string | null }[]; ledger: { id: number; code: string; name: string; closedOn?: string | null }[];
};
type PayoutRow = { orderId: number; orderNumber: string | null; platform: string; item: string | null; buyer: string | null; paidDay: string; openCents: number; preFeed?: boolean };
type Rule = {
  id: number; bankAccountId: number | null; pattern: string; isRegex: boolean; sign: string; minCents: number | null; maxCents: number | null;
  action: string; costCategory: string | null; business: string | null; enabled: boolean; hits: number;
};
type Draft = { pattern: string; isRegex: boolean; sign: string; bankAccountId: string; min: string; max: string; action: string; costCategory: string; business: string };

const dollarsToCents = (v: string) => (v.trim() === '' ? null : Math.round(Number(v) * 100));

export default function BankPage() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [off, setOff] = useState(false);
  const [tieData, setTieData] = useState<TieData>({ ties: [], removed: [] });
  const [txns, setTxns] = useState<Txn[]>([]);
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState('');
  const [fAcct, setFAcct] = useState('');
  const [fStatus, setFStatus] = useState('');
  const [hidePersonal, setHidePersonal] = useState(true);
  // Pending rows are hidden until they post (their amount and text can still change; matching waits for the posted row).
  const [hidePending, setHidePending] = useState(true);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [rules, setRules] = useState<Rule[]>([]);
  const [cats, setCats] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [tab, setTab] = useState<'txns' | 'review' | 'shortfalls' | 'payees' | 'merchants'>('txns');
  const [rvRows, setRvRows] = useState<Txn[] | null>(null); // the open rows the Review tab steps through (null until loaded)
  const [showHidden, setShowHidden] = useState(false);
  const inReview = tab === 'review';
  const [merchKey, setMerchKey] = useState(0);
  const [showPreFeed, setShowPreFeed] = useState(false);
  const [pick, setPick] = useState<{ id: number; amountCents: number; rows: PayoutRow[]; chosen: Set<number> } | null>(null);
  const [splitFor, setSplitFor] = useState<Txn | null>(null);
  const [dbFor, setDbFor] = useState<Txn | null>(null);
  const [costFor, setCostFor] = useState<{ id: number; category: string; business: string; row: Txn } | null>(null);

  const load = useCallback(async () => {
    const r = await api<Overview>('/api/books/bank');
    if (!r.ok) { setOff(true); return; }
    setOv(r.data);
    const ct = await api<TieData>('/api/books/bank/card-ties');
    if (ct.ok) setTieData(ct.data);
    const q = new URLSearchParams({ limit: '200', ...(fAcct ? { accountId: fAcct } : {}), ...(fStatus ? { status: fStatus } : {}), ...(hidePersonal ? { hidePersonal: '1' } : {}), ...(hidePending ? { hidePending: '1' } : {}) });
    const t = await api<Txn[]>(`/api/books/bank/transactions?${q}`);
    if (t.ok) setTxns(t.data as unknown as Txn[]);
    const ru = await api<{ rules: Rule[]; categories: string[] }>('/api/books/bank/rules');
    if (ru.ok) { setRules(ru.data.rules); setCats(ru.data.categories); }
    if (inReview) {
      // Open rows only (unmatched and suggested), newest first.
      const open = await api<Txn[]>(`/api/books/bank/transactions?${new URLSearchParams({ limit: '1000', status: 'unmatched', ...(hidePending ? { hidePending: '1' } : {}) })}`);
      if (open.ok) setRvRows((open.data as unknown as Txn[]).sort((x, y) => (x.postedDate === y.postedDate ? y.id - x.id : x.postedDate < y.postedDate ? 1 : -1)));
    }
  }, [fAcct, fStatus, hidePersonal, hidePending, inReview]);
  useEffect(() => { load(); }, [load]);

  async function run(label: string, fn: () => Promise<{ ok: boolean; data: { error?: string } & Record<string, unknown> }>) {
    setBusy(true); setMsg(`${label}...`);
    const r = await fn();
    setMsg(r.ok ? (r.data.kept != null ? `${label}: done. ${r.data.kept} transactions${r.data.from ? `, ${r.data.from} to ${r.data.to},` : ''} stay saved here, even after the bank removes the account.` : r.data.syncError ? `${label}: connected, but the first sync failed: ${r.data.syncError}` : `${label}: done`) : `${label} failed: ${r.data.error}`);
    setBusy(false);
    await load();
    return r.ok;
  }
  const connect = () => run('Connect', async () => { const r = await api<Record<string, unknown>>('/api/books/bank/connect', 'POST', { setupToken: token }); if (r.ok) setToken(''); return r; });
  const sync = () => run('Sync', () => api<Record<string, unknown>>('/api/books/bank/sync', 'POST'));
  const rematch = () => run('Match', () => api<Record<string, unknown>>('/api/books/bank/match', 'POST'));
  const link = (id: number, body: Record<string, unknown>) => api(`/api/books/bank/accounts/${id}`, 'PATCH', body).then(load);
  const markClosed = (a: Acct) => {
    const d = prompt('The bank closed this account on (YYYY-MM-DD):', a.lastPostedDate ?? a.balanceDate ?? '');
    if (d) run('Mark closed', () => api(`/api/books/bank/accounts/${a.id}`, 'PATCH', { closedOn: d.trim() }));
  };
  const reopen = (a: Acct) => run('Reopen', () => api(`/api/books/bank/accounts/${a.id}`, 'PATCH', { closedOn: null }));
  const writeOff = (a: Acct) => { if (confirm('Write off what is left in this account as an expense? To record a transfer out instead, pair the two rows (t#id) in Transactions.')) run('Write off', () => api(`/api/books/bank/accounts/${a.id}`, 'PATCH', { writeOff: true })); };
  const act = (id: number, body: Record<string, unknown>) => run('Update', () => api<Record<string, unknown>>(`/api/books/bank/transactions/${id}`, 'PATCH', body));
  const personalSelected = () => run('Personal', async () => {
    const r = await api<Record<string, unknown>>('/api/books/bank/transactions/personal', 'POST', { txnIds: [...sel] });
    if (r.ok) setSel(new Set());
    return r;
  });
  const ignoreSelected = () => run('Ignore', async () => {
    const r = await api<Record<string, unknown>>('/api/books/bank/transactions/ignore', 'POST', { txnIds: [...sel] });
    if (r.ok) setSel(new Set());
    return r;
  });
  // Ignore is only for accounts that are not in the books; every selected row must be on one that is in the list.
  const canIgnoreSel = sel.size > 0 && txns.filter(t => sel.has(t.id)).length === sel.size && txns.every(t => !sel.has(t.id) || !t.mapped);
  // From the Merchants tab: the merchant's pattern (plain text, debits, any account), the user edits it, then saves.
  const startMerchantRule = (g: MerchantGroup, action: 'personal' | 'ignore') => setDraft({
    // One account: the rule starts on that account, so a retailer's personal rule can't catch the resell cards' charges.
    pattern: g.pattern, isRegex: false, sign: 'debit', bankAccountId: g.accounts.length === 1 ? String(g.accounts[0].id) : '',
    min: '', max: '', action, costCategory: cats[0] ?? '', business: 'resell',
  });
  // "Make a rule from this": the merchant word, the sign, this row's account; the user edits, then saves.
  const startRule = (t: Txn) => setDraft({
    pattern: merchantKey(t.description) || t.description.slice(0, 40), isRegex: false, sign: t.amountCents < 0 ? 'debit' : 'credit',
    bankAccountId: String(t.accountId), min: '', max: '', action: 'personal', costCategory: cats[0] ?? '', business: 'resell',
  });
  const saveRule = () => draft && run('Save rule', async () => {
    const r = await api<Record<string, unknown>>('/api/books/bank/rules', 'POST', {
      pattern: draft.pattern, isRegex: draft.isRegex, sign: draft.sign, bankAccountId: draft.bankAccountId ? Number(draft.bankAccountId) : null,
      minCents: dollarsToCents(draft.min), maxCents: dollarsToCents(draft.max), action: draft.action,
      ...(draft.action === 'cost' ? { costCategory: draft.costCategory, business: draft.business } : {}),
    });
    if (r.ok) { setDraft(null); setMerchKey(k => k + 1); }
    return r;
  });
  // A deposit that covers several orders: the open payout orders with checkboxes and a running total against the deposit.
  const startPick = async (t: Txn) => {
    const r = await api<{ payouts: PayoutRow[] }>('/api/books/bank/payouts');
    if (r.ok) setPick({ id: t.id, amountCents: t.amountCents, rows: r.data.payouts, chosen: new Set() });
    else setMsg(`Could not load orders: ${(r.data as { error?: string }).error ?? 'error'}`);
  };
  const startCost = (t: Txn) => setCostFor({ id: t.id, category: cats[0] ?? '', business: 'resell', row: t });
  const startSplit = (t: Txn) => setSplitFor(t);
  const startDarkbloom = (t: Txn) => setDbFor(t);
  const rowHandlers = { act, startPick, startRule, startCost, startSplit, startDarkbloom, cardAccts: ov?.accounts.filter(a => a.creditCardId != null && !a.closedOn).map(a => ({ id: a.id, name: a.name })) };
  const toggle = (id: number) => setSel(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function upload(file: File | null) {
    if (!file) return;
    setMsg('Importing...');
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch('/api/books/bank/ofx', { method: 'POST', body: fd });
    const d = await r.json().catch(() => ({}));
    setMsg(r.ok ? `Imported ${d.inserted} new, ${d.updated} changed (${d.accounts} account${d.accounts === 1 ? '' : 's'})` : `Import failed: ${d.error}`);
    load();
  }

  if (off) return <BooksShell title="Bank feed"><Off /></BooksShell>;
  if (!ov) return <BooksShell title="Bank feed"><div className="text-gray-400 text-sm">Loading...</div></BooksShell>;
  const c = ov.connection;
  const hiddenAccts = ov.accounts.filter(a => a.hidden);
  const shownAccts = showHidden ? ov.accounts : ov.accounts.filter(a => !a.hidden);

  const needSorting = shownAccts.reduce((t, a) => t + (a.counts.unmatched ?? 0) + (a.counts.suggested ?? 0), 0);
  return (
    <BooksShell title="Bank feed">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="text-2xl font-semibold text-white">{needSorting === 0 ? 'Nothing needs sorting.' : `${needSorting} ${needSorting === 1 ? 'charge needs' : 'charges need'} sorting.`}</p>
        {c && <button disabled={busy} className="border border-gray-500 text-gray-100 hover:bg-gray-800 disabled:opacity-50 text-sm px-3 py-1.5 min-h-11 sm:min-h-0 rounded-md focus-visible:outline-2 focus-visible:outline-blue-400" onClick={sync}>Sync now</button>}
      </div>
      {!ov.encryptionConfigured && <div className="text-sm text-amber-300 border border-amber-700 rounded-md p-3">The server has no valid <code>EXTENSION_DATA_KEY</code> (64 hex characters), so a SimpleFIN connection cannot be saved. File upload still works.</div>}
      {msg && <div className="text-xs text-gray-400 break-all">{msg}</div>}
      {/* A failed row action used to show only up here, out of sight of the row: repeat it where it is seen. */}
      {msg && / failed: /.test(msg) && <div role="alert" className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 max-w-[90vw] text-sm text-red-200 bg-red-950 border border-red-700 rounded-md px-3 py-2 shadow-lg flex gap-3">
        <span className="break-words">{msg}</span><button className="text-red-300" aria-label="Dismiss" onClick={() => setMsg('')}>×</button>
      </div>}
      <NeedsLook onChanged={load} />

      <div className="flex flex-wrap gap-x-4 text-sm border-b border-gray-800">
        <button aria-current={tab === 'txns' ? 'page' : undefined} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === 'txns' ? 'text-white' : 'text-gray-400'}`} onClick={() => setTab('txns')}>Transactions</button>
        <button aria-current={tab === 'review' ? 'page' : undefined} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === 'review' ? 'text-white' : 'text-gray-400'}`} onClick={() => { setRvRows(null); setTab('review'); }}>Review</button>
        <button aria-current={tab === 'shortfalls' ? 'page' : undefined} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === 'shortfalls' ? 'text-white' : 'text-gray-400'}`} onClick={() => setTab('shortfalls')}>Shortfalls</button>
        <button aria-current={tab === 'payees' ? 'page' : undefined} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === 'payees' ? 'text-white' : 'text-gray-400'}`} onClick={() => setTab('payees')}>Payers</button>
        <button aria-current={tab === 'merchants' ? 'page' : undefined} className={`min-h-11 focus-visible:outline-2 focus-visible:outline-blue-400 ${tab === 'merchants' ? 'text-white' : 'text-gray-400'}`} onClick={() => setTab('merchants')}>Merchants</button>
      </div>
      {tab === 'shortfalls' && <Shortfalls onChanged={load} />}
      {tab === 'payees' && <Payees onChanged={load} />}
      {tab === 'review' && <Review rows={rvRows} h={rowHandlers} busy={busy} paused={!!(pick || costFor || draft || splitFor || dbFor)} onExit={() => setTab('txns')} />}
      {tab === 'merchants' && <Merchants onRule={startMerchantRule} onChanged={load} reloadKey={merchKey} />}

      {tab === 'txns' && <>
      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Transactions</h2>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <select aria-label="Account" className="input sm:w-auto max-sm:min-h-11" value={fAcct} onChange={e => setFAcct(e.target.value)}><option value="">All accounts</option>{ov.accounts.filter(a => !a.hidden).map(a => <option key={a.id} value={a.id}>{a.name}{a.closedOn ? ' (closed)' : ''}</option>)}</select>
          <select aria-label="Status" className="input sm:w-auto max-sm:min-h-11" value={fStatus} onChange={e => setFStatus(e.target.value)}>
            <option value="">Any status</option>{['unmatched', 'suggested', 'matched', 'ignored'].map(s => <option key={s} value={s}>{s === 'unmatched' ? 'unmatched (with suggested)' : s}</option>)}
          </select>
          <label className="flex items-center gap-2 min-h-11 sm:min-h-0 text-gray-300"><input type="checkbox" checked={hidePersonal} onChange={e => setHidePersonal(e.target.checked)} />Hide personal</label>
          <label className="flex items-center gap-2 min-h-11 sm:min-h-0 text-gray-300"><input type="checkbox" checked={hidePending} onChange={e => setHidePending(e.target.checked)} />Hide pending</label>
          {sel.size > 0 && <button disabled={busy} className="text-amber-300 border border-amber-700 rounded-md px-3 min-h-11 sm:min-h-0" onClick={personalSelected}>Mark {sel.size} personal</button>}
          {sel.size > 0 && <button disabled={busy || !canIgnoreSel} title={canIgnoreSel ? '' : 'Some selected rows are on an account in your books'} className="text-gray-300 border border-gray-600 rounded-md px-3 min-h-11 sm:min-h-0 disabled:opacity-50" onClick={ignoreSelected}>Ignore {sel.size}</button>}
        </div>
        <ul className="border-t border-gray-800 text-sm text-gray-200">
          {txns.length === 0 && <li className="py-3 text-gray-400">Nothing yet.</li>}
          {txns.map(t => (
            <li key={t.id} className="relative grid grid-cols-[2.75rem_minmax(0,1fr)_auto] gap-x-2 gap-y-1 py-2 border-b border-gray-800 md:grid-cols-[2.75rem_5.5rem_9rem_minmax(0,1fr)_7rem_12rem_auto]">
              {isOpenTxn(t)
                ? <label className="flex items-center justify-center max-md:min-h-11 md:col-start-1 md:row-start-1"><input type="checkbox" aria-label="select" className="size-5" checked={sel.has(t.id)} onChange={() => toggle(t.id)} /></label>
                : <span className="md:col-start-1 md:row-start-1" />}
              <span className="min-w-0 break-words md:col-start-4 md:row-start-1 max-md:self-center">{t.description}</span>
              <span className={`text-right tabular-nums whitespace-nowrap md:col-start-5 md:row-start-1 max-md:self-center ${t.amountCents < 0 ? 'text-red-300' : 'text-green-300'}`}>{money(t.amountCents)}</span>
              <div className="col-span-2 col-start-2 flex flex-wrap items-start gap-x-3 gap-y-1 text-xs text-gray-300 md:contents md:text-gray-200">
                <span className="md:col-start-2 md:row-start-1">{dayText(t.postedDate)}{t.pending ? ' (pending)' : ''}<span className="block text-xs text-gray-400" title="Type t#this in another row's Link box to pair the two as a transfer">t#{t.id}</span></span>
                <span className="md:col-start-3 md:row-start-1 md:text-sm">{t.accountName}</span>
                <span className="min-w-0 max-w-full md:col-start-6 md:row-start-1 md:text-sm"><TxnStatus t={t} /></span>
              </div>
              <div className="col-span-2 col-start-2 md:col-start-7 md:row-start-1 md:col-span-1"><RowActions t={t} h={rowHandlers} /></div>
            </li>
          ))}
        </ul>
      </div>

      </>}

      {pick && (() => {
        const total = pick.rows.filter(r => pick.chosen.has(r.orderId)).reduce((a, r) => a + r.openCents, 0);
        const diff = total - pick.amountCents;
        return (
          <div className="border border-gray-700 rounded-md p-3 space-y-2 text-sm">
            <div className="font-medium text-white">Orders paid by deposit row #{pick.id} ({money(pick.amountCents)})</div>
            <div className="max-h-64 overflow-auto space-y-1">
              {pick.rows.filter(r => showPreFeed || !r.preFeed).map(r => (
                <label key={r.orderId} className="flex items-center gap-2 text-xs text-gray-300">
                  <input type="checkbox" checked={pick.chosen.has(r.orderId)} onChange={() => setPick(p => { if (!p) return p; const n = new Set(p.chosen); if (n.has(r.orderId)) n.delete(r.orderId); else n.add(r.orderId); return { ...p, chosen: n }; })} />
                  <span>#{r.orderId}{r.orderNumber ? ` ${r.orderNumber}` : ''} {r.buyer ?? ''} {r.platform}, paid {r.paidDay}, owed {money(r.openCents)}{r.item ? ` - ${r.item.slice(0, 40)}` : ''}</span>
                </label>
              ))}
              {pick.rows.filter(r => !r.preFeed).length === 0 && <div className="text-xs text-gray-400">No paid orders are waiting for a deposit.</div>}
              {pick.rows.some(r => r.preFeed) && (
                <button className="text-xs text-blue-400" onClick={() => setShowPreFeed(v => !v)}>
                  {showPreFeed ? 'Hide' : 'Show'} {pick.rows.filter(r => r.preFeed).length} paid before your bank history starts
                </button>
              )}
            </div>
            <div className={`text-xs ${diff === 0 ? 'text-green-300' : diff > 0 ? 'text-amber-300' : 'text-red-300'}`}>
              Chosen {money(total)} of {money(pick.amountCents)}{diff > 0 ? `; ${money(diff)} short, you classify it on the Shortfalls tab` : diff < 0 ? '; the orders are owed less than the deposit' : ''}
            </div>
            <div className="flex gap-2">
              <button disabled={busy || pick.chosen.size === 0 || diff < 0} className="bg-blue-600 text-white px-3 py-1 rounded-md disabled:opacity-50" onClick={() => { const p = pick; setPick(null); act(p.id, { action: 'deposit', orderIds: [...p.chosen] }); }}>Link {pick.chosen.size} order{pick.chosen.size === 1 ? '' : 's'}</button>
              <button className="text-gray-400" onClick={() => setPick(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}

      {splitFor && <SplitEditor key={splitFor.id} row={splitFor} cats={cats} busy={busy} onCancel={() => setSplitFor(null)} onSubmit={parts => { const id = splitFor.id; setSplitFor(null); act(id, { action: 'split', parts }); }} />}

      {dbFor && <DarkbloomCostForm key={dbFor.id} row={dbFor} onCancel={() => setDbFor(null)} onDone={m => { setDbFor(null); setMsg(m); load(); }} />}

      {costFor && (
        <div className="border border-gray-700 rounded-md p-3 space-y-2 text-sm">
          <div className="font-medium text-white">Make a cost entry from row #{costFor.id}</div>
          <div className="text-xs text-gray-400">Uses the row's date, amount and description, paid from this account. The cost posts the expense; the row is linked as a cost and posts nothing itself.</div>
          <div className="flex flex-wrap gap-2">
            <select className="input" value={costFor.category} onChange={e => setCostFor({ ...costFor, category: e.target.value })}>{cats.map(k => <option key={k} value={k}>{k}</option>)}</select>
            <select className="input" value={costFor.business} onChange={e => setCostFor({ ...costFor, business: e.target.value })}><option value="resell">Resell</option><option value="darkbloom">Darkbloom</option><option value="shared">Shared</option></select>
            {costFor.business === 'darkbloom'
              // Darkbloom's costs live in bloom-ledger (the books read them from there), so this posts to the ledger instead
              ? <button disabled={busy} className="bg-blue-600 text-white px-3 py-1 rounded-md disabled:opacity-50" title="Darkbloom costs are kept in bloom-ledger. For a charge suggested as a blocked order, use Darkbloom purchase on the row: it takes the order's items and cost."
                  onClick={() => { const r = costFor.row; setCostFor(null); setDbFor(r); }}>Post to bloom-ledger…</button>
              : <button disabled={busy || !costFor.category} className="bg-blue-600 text-white px-3 py-1 rounded-md disabled:opacity-50" onClick={() => { const c = costFor; setCostFor(null); act(c.id, { action: 'cost', category: c.category, business: c.business }); }}>Create cost</button>}
            <button className="text-gray-400" onClick={() => setCostFor(null)}>Cancel</button>
          </div>
        </div>
      )}

      {draft && (
        <div className="border border-gray-700 rounded-md p-3 space-y-2 text-sm">
          <div className="font-medium text-white">New rule</div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-gray-400 space-y-1"><span>Description contains</span><input className="input w-48" value={draft.pattern} onChange={e => setDraft({ ...draft, pattern: e.target.value })} /></label>
            <label className="text-xs text-gray-400 inline-flex items-center gap-1"><input type="checkbox" checked={draft.isRegex} onChange={e => setDraft({ ...draft, isRegex: e.target.checked })} />regex</label>
            <select className="input" value={draft.sign} onChange={e => setDraft({ ...draft, sign: e.target.value })}><option value="debit">Debits</option><option value="credit">Credits</option><option value="any">Either</option></select>
            <select className="input" value={draft.bankAccountId} onChange={e => setDraft({ ...draft, bankAccountId: e.target.value })}><option value="">Any account</option>{ov.accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
            <input className="input w-20" placeholder="min $" value={draft.min} onChange={e => setDraft({ ...draft, min: e.target.value })} />
            <input className="input w-20" placeholder="max $" value={draft.max} onChange={e => setDraft({ ...draft, max: e.target.value })} />
            <select className="input" value={draft.action} onChange={e => setDraft({ ...draft, action: e.target.value })}>
              <option value="personal">Personal</option><option value="ignore">Ignore (accounts not in your books)</option><option value="cost">Make a cost entry</option>
              <option value="darkbloom">Darkbloom payout (link only)</option><option value="darkbloom_topup">Darkbloom top-up (link only)</option><option value="darkbloom_cost">Darkbloom cost (link only: already in bloom-ledger)</option><option value="interest">Interest earned</option><option value="utility">Utility payment</option><option value="cashback_portal">Portal cashback payment</option>
              {ov.accounts.map(a => <option key={a.id} value={`transfer_to:${a.id}`}>Transfer to {a.name}</option>)}
            </select>
            {draft.action === 'cost' && <>
              <select className="input" value={draft.costCategory} onChange={e => setDraft({ ...draft, costCategory: e.target.value })}>{cats.map(k => <option key={k} value={k}>{k}</option>)}</select>
              <select className="input" value={draft.business} onChange={e => setDraft({ ...draft, business: e.target.value })}><option value="resell">Resell</option><option value="darkbloom">Darkbloom</option><option value="shared">Shared</option></select>
            </>}
            <button disabled={busy || !draft.pattern.trim()} className="bg-blue-600 text-white px-3 py-1 rounded-md disabled:opacity-50" onClick={saveRule}>Save rule</button>
            <button className="text-gray-400" onClick={() => setDraft(null)}>Cancel</button>
          </div>
          <div className="text-xs text-gray-400">A rule acts on every open row it matches, now and after each sync, and is applied without asking. Undo on a row keeps that row out of the rules.</div>
        </div>
      )}

      {tab === 'txns' && <>
      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Rules</h2>
        {rules.length === 0 ? <div className="text-xs text-gray-400">No rules yet. Use "Make a rule from this" on a transaction.</div> : (
          <Table head={['Matches', 'Account', 'Amount', 'Does', 'Hits', '']} rows={rules.map(r => [
            <span key="p" className={r.enabled ? '' : 'text-gray-400'}>{r.isRegex ? `/${r.pattern}/` : `"${r.pattern}"`} ({r.sign})</span>,
            r.bankAccountId ? (ov.accounts.find(a => a.id === r.bankAccountId)?.name ?? `#${r.bankAccountId}`) : 'any',
            r.minCents != null || r.maxCents != null ? `${r.minCents != null ? money(r.minCents) : ''} - ${r.maxCents != null ? money(r.maxCents) : ''}` : 'any',
            r.action.startsWith('transfer_to:') ? `transfer to ${ov.accounts.find(a => a.id === Number(r.action.slice(12)))?.name ?? r.action.slice(12)}` : `${r.action}${r.costCategory ? ` (${r.costCategory})` : ''}`,
            String(r.hits),
            <div key="x" className="flex gap-2 text-xs">
              <button className="text-blue-400" onClick={() => api(`/api/books/bank/rules/${r.id}`, 'PATCH', { enabled: !r.enabled }).then(load)}>{r.enabled ? 'Disable' : 'Enable'}</button>
              <button className="text-red-400" onClick={() => { if (confirm('Delete this rule? Rows it already matched stay matched.')) api(`/api/books/bank/rules/${r.id}`, 'DELETE').then(load); }}>Delete</button>
            </div>,
          ])} />
        )}
      </div>
      </>}

      <details open={!c || !!c.lastError || c.errors.length > 0} className="border border-gray-800 rounded-md p-3 space-y-3">
        <summary className="text-sm font-medium text-white cursor-pointer py-3">Bank connection and accounts<span className="ml-3 text-xs font-normal text-gray-400">{c ? `Last sync ${c.lastSyncAt ? new Date(c.lastSyncAt).toLocaleString() : 'never'}` : 'Not connected'}</span></summary>
      <p className="text-xs text-gray-400">Read-only feed from SimpleFIN Bridge, plus OFX/QFX file upload for any bank it cannot reach. Accepting a suggestion links the transaction; it posts to the books only when bank posting is on (Reconcile tab). Ignore is for accounts that are not in your books; on a mapped account use Personal.</p>
      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">SimpleFIN</h2>
        {c ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-gray-300">
            <span>Connected. Last sync: {c.lastSyncAt ? new Date(c.lastSyncAt).toLocaleString() : 'never'}</span>
            <button disabled={busy} className="border border-gray-600 text-gray-200 px-3 py-1.5 min-h-11 sm:min-h-0 rounded-md" onClick={rematch}>Re-run matching</button>
            <button disabled={busy} className="text-xs text-red-400 min-h-11 sm:min-h-0 px-2" onClick={() => { if (confirm('Disconnect SimpleFIN? Saved accounts and transactions stay.')) run('Disconnect', () => api('/api/books/bank/connect', 'DELETE')); }}>Disconnect</button>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-gray-400 space-y-1"><span>Setup Token (from bridge.simplefin.org)</span>
              <input className="input w-full sm:w-96" type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} placeholder="paste the Setup Token" /></label>
            <button disabled={busy || !token.trim() || !ov.encryptionConfigured} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-3 py-1.5 min-h-11 sm:min-h-0 rounded-md" onClick={connect}>Connect</button>
          </div>
        )}
        {c?.lastError && <div role="alert" className="text-sm text-red-400">Last sync failed: {c.lastError}. Use Sync now to try again.</div>}
        {c && c.errors.length > 0 && (
          <div className="text-sm text-amber-300 border border-amber-700 rounded-md p-3 space-y-1">
            <div className="font-medium">SimpleFIN reported problems:</div>
            {c.errors.map((e, i) => (
              <div key={i} className="space-y-0.5">
                <div><span className="font-medium">{e.help.who}</span>: {e.help.meaning}{e.help.since && <span className="text-amber-200/70"> Since {e.help.since} ({e.help.days} day{e.help.days === 1 ? '' : 's'}).</span>}</div>
                <div>{e.help.action}{e.help.link && <> <a href={e.help.link.url} target="_blank" rel="noopener noreferrer" className="inline-block ml-1 border border-amber-600 text-amber-200 px-2 py-0.5 rounded-md">{e.help.link.label}</a></>}</div>
                {e.detail && <div className="text-xs text-amber-200/70">
                  Last clean balance {e.detail.lastCleanBalanceDate ?? 'unknown'}; newest transaction held {e.detail.newestPostedDate ?? 'none'}; balance as of {e.detail.balanceDate ?? 'unknown'}.
                  {e.detail.unaccountedCents != null && <> About {money(Math.abs(e.detail.unaccountedCents))} unaccounted for since {e.detail.unaccountedSince}.</>}
                </div>}
                <div className="text-xs text-gray-400"><code>{e.code}</code> {e.msg}</div>
              </div>
            ))}
          </div>
        )}
        {c && c.recent.length > 0 && (
          <details className="text-xs text-gray-400">
            <summary className="cursor-pointer">Recent problems (30 days)</summary>
            <ul className="mt-1 space-y-0.5">{c.recent.map((r, i) => <li key={i}>{r.who}: {r.meaning} {r.from} to {r.to} <code className="text-gray-400">{r.code}</code></li>)}</ul>
          </details>
        )}
      </div>
      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Accounts</h2>
        <Table head={['Account', 'Kind', 'Last 4', 'Balance', 'Card', 'Ledger account', 'Business', 'Interest', 'Open / suggested', '']} rows={shownAccts.map(a => [
          <div key="n"><div>{a.name}{a.closedOn && <span className="ml-2 text-xs text-gray-400 border border-gray-600 rounded px-1">Closed {a.closedOn}</span>}</div><div className="text-xs text-gray-400">{a.orgName ?? a.provider}{a.bankName && a.bankName !== a.name ? `, ${a.bankName}` : ''}</div>
            {tieBlockShown(a, tieData) ? <CardTies accountId={a.id} data={tieData} cards={ov.cards} ownCardIds={new Set(ov.accounts.map(x => x.creditCardId).filter((x): x is number => x != null))} onChanged={load} /> : null}
            {a.closedOn && a.leftoverMessage && <div className="text-xs text-amber-300">{a.leftoverMessage}{a.ledgerAccountId || a.creditCardId ? <> <button className="underline" onClick={() => writeOff(a)}>write off</button></> : null}</div>}
            {a.closedOn && !!a.postCloseRows && <div className="text-xs text-amber-300">{a.postCloseRows} row{a.postCloseRows === 1 ? '' : 's'} after the close, left for review</div>}</div>,
          a.kind,
          a.last4 ?? '-',
          <div key="b">{money(a.balanceCents)}<div className="text-xs text-gray-400">{a.balanceDate ?? ''}</div></div>,
          <select key="c" className="input min-w-36" value={a.creditCardId ?? ''} onChange={e => link(a.id, { creditCardId: e.target.value ? Number(e.target.value) : null })}>
            <option value="">none</option>{ov.cards.map(k => <option key={k.id} value={k.id}>{k.name}{k.last4 ? ` ${k.last4}` : ''}{k.closedOn ? ' (closed)' : ''}</option>)}
          </select>,
          <select key="l" className="input" value={a.ledgerAccountId ?? ''} onChange={e => link(a.id, { ledgerAccountId: e.target.value ? Number(e.target.value) : null })}>
            <option value="">none</option>{ov.ledger.map(k => <option key={k.id} value={k.id}>{k.code} {k.name}{k.closedOn ? ' (closed)' : ''}</option>)}
          </select>,
          a.ledgerAccountId && a.business != null
            ? <select key="biz" className="input" title="Where this account's interest is credited. Personal: whatever no order or transfer claims within a week is marked Personal by itself." value={a.personal ? 'personal' : a.business ?? 'shared'} onChange={e => link(a.id, e.target.value === 'personal' ? { personal: true } : { personal: false, business: e.target.value })}>
              <option value="resell">Resell</option><option value="darkbloom">AI (Darkbloom)</option><option value="shared">Shared</option><option value="personal">Personal</option>
            </select>
            : <span key="biz" className="text-xs text-gray-400">-</span>,
          <select key="i" className="input min-w-44" title="Where this account's interest rows go on their own. Automatic follows how earlier interest was classified, then the mapping." value={a.interestMode ?? ''} onChange={e => link(a.id, { interestMode: e.target.value || null })}>
            <option value="">Automatic{a.interestEffective ? ` (${a.interestEffective.mode})` : ''}</option>
            <option value="business">Business interest income</option><option value="personal">Personal</option><option value="ask">Ask me</option>
          </select>,
          `${a.counts.unmatched ?? 0} / ${a.counts.suggested ?? 0}`,
          a.closedOn
            ? <button key="h" className="text-xs text-blue-400" onClick={() => reopen(a)}>Reopen</button>
          : a.hidden
            ? <button key="h" className="text-xs text-blue-400" onClick={() => link(a.id, { hidden: false })}>Unhide</button>
            : !a.creditCardId && !a.ledgerAccountId
              ? <span key="h" className="space-x-2"><button className="text-xs text-gray-400" title="Leave this account out of the lists, review and matching" onClick={() => link(a.id, { hidden: true })}>Hide</button><button className="text-xs text-gray-400" title="The bank closed it" onClick={() => markClosed(a)}>Mark closed</button></span>
              : <button key="h" className="text-xs text-gray-400" title="The bank closed it; history and links stay" onClick={() => markClosed(a)}>Mark closed</button>,
        ])} />
        {hiddenAccts.length > 0 && <button className="text-xs text-gray-400" onClick={() => setShowHidden(v => !v)}>{hiddenAccts.length} hidden account{hiddenAccts.length === 1 ? '' : 's'} ({showHidden ? 'hide' : 'show'})</button>}
        <label className="text-xs text-gray-400 inline-flex flex-wrap items-center gap-2">Upload OFX / QFX (up to 25 MB):
          <input type="file" accept=".ofx,.qfx,.xml" onChange={e => { upload(e.target.files?.[0] ?? null); e.target.value = ''; }} /></label>
      </div>
      </details>

      <AmazonPayments onChanged={load} />
    </BooksShell>
  );
}
