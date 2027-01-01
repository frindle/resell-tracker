// The brokerage links on the Taxes tab: the person's own SnapTrade or Plaid key, and the totals last read with it, one encrypted setting each.
import { prisma, getSetting, upsertSetting } from '../db';
import { hasEncryptionKey } from '../secrets';
import { withKeyedLock } from '../keyedLock';
import { laDay } from '../books/dates.ts';
import { BudgetError } from './api.ts';
import { exchange, linkToken, PlaidError, readPlaid, removeLogin } from './plaid.ts';
import { readSnapTrade, SnapTradeError } from './snaptrade.ts';
import { gainsOf, startPositions, type Gains, type Position, type Trade } from './taxGains.ts';
import { TAX_YEAR } from './tax.ts';

export type Source = 'snaptrade' | 'plaid';
/** `consumerKey` is SnapTrade's word for the secret half; Plaid's secret is kept under the same name. */
export type LinkKey = { clientId: string; consumerKey: string };
/** One Plaid sign-in. Plaid's free plan allows 10 ever, so a token is saved before anything else can fail. */
export type Login = { id: string; token: string; name: string };
/** One account as read, before the sums. */
export type AccountRead = { id: string; name: string; type: string; trades: Trade[]; held: Map<string, Position> };
export type BrokerAccount = Gains & { id: string; name: string; /** Sales in a retirement account are not taxed. */ taxable: boolean; /** The same sums for the year before, to hold against the broker's own tax form. `unsure` is how many sales had no certain cost. Not part of any estimate. */ lastYear?: { shortCents: number; longCents: number; sales: number; unsure: number; positions: number; withCost: number; withLots: number } };
export type BrokerLink = { source: Source; asOf: string; accounts: BrokerAccount[]; logins: { id: string; name: string }[] };
type Stored = LinkKey & { asOf: string; accounts: BrokerAccount[]; logins?: Login[]; /** What each account held when the year began, by account id. It cannot be read again later, so only Unlink removes it. */ starts?: Record<string, [symbol: string, units: number, cost: number | null][]> };
/** The year's first trading day. Until then the start can still be corrected by a late figure. */
const SETTLED = `${TAX_YEAR}-01-04`;

const SOURCES: Source[] = ['snaptrade', 'plaid'];
export const sourceOf = (v: unknown): Source => { const s = SOURCES.find(x => x === (v ?? 'snaptrade')); if (!s) throw new BudgetError(400, 'unknown brokerage link'); return s; };
const RETIREMENT = /\b(ira|roth|rollover|sep|simple|401k?|403b?|457b?|hsa|529|pension|retirement|keogh)\b/i;

async function load(userId: number, source: Source): Promise<Stored | null> {
  try { const s = JSON.parse((await getSetting(userId, `budget.${source}`))?.value || 'null'); return s?.clientId && s?.consumerKey ? s : null; } catch { return null; }
}
async function need(userId: number, source: Source): Promise<Stored> {
  const s = await load(userId, source);
  if (!s) throw new BudgetError(400, 'no brokerage is linked yet');
  return s;
}
async function store(userId: number, source: Source, s: Stored): Promise<void> {
  if (!hasEncryptionKey()) throw new BudgetError(409, 'EXTENSION_DATA_KEY is not set, so the key cannot be stored safely.');
  await upsertSetting(userId, `budget.${source}`, JSON.stringify(s));
}

/** What the page may see. Keys and sign-in tokens never leave the server. */
export async function brokerView(userId: number): Promise<BrokerLink[]> {
  const all = await Promise.all(SOURCES.map(async source => ({ source, s: await load(userId, source) })));
  return all.flatMap(({ source, s }) => (s ? [{ source, asOf: s.asOf, accounts: s.accounts, logins: (s.logins ?? []).map(l => ({ id: l.id, name: l.name })) }] : []));
}

/** One change at a time per link, and a provider's own refusal becomes an answer the page can show. */
const locked = <T>(userId: number, source: Source, fn: () => Promise<T>): Promise<T> => withKeyedLock(`budget.${source}:${userId}`, async () => {
  try { return await fn(); } catch (e) {
    if (e instanceof SnapTradeError || e instanceof PlaidError) throw new BudgetError(502, e.message);
    throw e;
  }
});

/** All or nothing: a half-read link would quietly lower the estimate. */
async function read(userId: number, source: Source, s: Stored): Promise<void> {
  const today = laDay(new Date()), found = source === 'plaid' ? await readPlaid(s, s.logins ?? [], today) : await readSnapTrade(s);
  const starts = { ...s.starts };
  const accounts = found.map((a): BrokerAccount => {
    const kept = starts[a.id] && new Map(starts[a.id].map(([symbol, units, cost]): [string, Position] => [symbol, { units, cost }]));
    const start = startPositions(kept ?? null, a.held, a.trades, TAX_YEAR, today, SETTLED);
    if (start) starts[a.id] = [...start].map(([symbol, p]) => [symbol, p.units, p.cost]);
    const before = gainsOf(a.trades, a.held, TAX_YEAR - 1), sales = a.trades.filter(t => t.type === 'SELL' && t.day.startsWith(`${TAX_YEAR - 1}-`)).length, held = [...a.held.values()];
    return {
      id: a.id, name: a.name, taxable: s.accounts.find(x => x.id === a.id)?.taxable ?? !RETIREMENT.test(`${a.type} ${a.name}`.replace(/_/g, ' ')), ...gainsOf(a.trades, a.held, TAX_YEAR, start),
      lastYear: { shortCents: before.shortCents, longCents: before.longCents, sales, unsure: before.unsure.length, positions: held.length, withCost: held.filter(p => p.cost != null).length, withLots: held.filter(p => p.lots).length },
    };
  });
  await store(userId, source, { ...s, asOf: today, accounts, starts });
}

/** Reads every linked account again. With `key` it replaces the stored key, but only after that key has worked. */
export const syncBrokers = (userId: number, source: Source, key?: LinkKey): Promise<void> => locked(userId, source, async () => {
  if (!hasEncryptionKey()) throw new BudgetError(409, 'EXTENSION_DATA_KEY is not set, so the key cannot be stored safely.');
  const old = key ? await load(userId, source) : await need(userId, source);
  if (key && source === 'plaid') await linkToken(key, userId); // nothing to read yet, so this is the test of the key
  await read(userId, source, { asOf: '', accounts: [], ...old, ...key } as Stored);
});

export const setTaxable = (userId: number, source: Source, id: unknown, taxable: unknown): Promise<void> => locked(userId, source, async () => {
  const s = await load(userId, source), a = s?.accounts.find(x => x.id === id);
  if (!s || !a || typeof taxable !== 'boolean') throw new BudgetError(400, 'choose one of the linked accounts');
  a.taxable = taxable;
  await store(userId, source, s);
});

export const plaidLinkToken = (userId: number, loginId?: string): Promise<string> => locked(userId, 'plaid', async () => {
  const s = await need(userId, 'plaid'), login = s.logins?.find(l => l.id === loginId);
  if (loginId && !login) throw new BudgetError(400, 'no such login');
  return linkToken(s, userId, login);
});

/** Called after the sign-in window closes. The login is saved first, so a failed read never loses it. */
export const addPlaidLogin = (userId: number, publicToken: string, name: string): Promise<void> => locked(userId, 'plaid', async () => {
  const s = await need(userId, 'plaid'), login = { ...(await exchange(s, publicToken)), name };
  const next = { ...s, logins: [...(s.logins ?? []).filter(l => l.id !== login.id), login] };
  await store(userId, 'plaid', next);
  await read(userId, 'plaid', next);
});

/** Forgets the key and the figures, and for Plaid also ends its access to each login. */
export const unlinkBrokers = (userId: number, source: Source): Promise<void> => locked(userId, source, async () => {
  const s = await load(userId, source);
  for (const l of s?.logins ?? []) await removeLogin(s!, l).catch(e => {
    // Already ended on Plaid's side, or the key is dead: there is nothing left to end, and the link must still be removable.
    if (!(e instanceof PlaidError) || !['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN', 'INVALID_API_KEYS'].includes(e.code)) throw e;
  });
  await prisma.setting.deleteMany({ where: { userId, key: `budget.${source}` } });
});
