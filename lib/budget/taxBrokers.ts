// The brokerage links on the Taxes tab: the person's own SnapTrade or Plaid key, and the totals last read with it, one encrypted setting each.
import { prisma, getSetting, upsertSetting } from '../db';
import { hasEncryptionKey } from '../secrets';
import { withKeyedLock } from '../keyedLock';
import { laDay } from '../books/dates.ts';
import { isRealDay } from '../books/commission.ts';
import { BudgetError } from './api.ts';
import { begin, fieldList, finish, listTools, McpError, ownGains, renew, revoke, type McpAuth, type McpPending, type McpTool } from './mcp.ts';
import { exchange, linkToken, PlaidError, readPlaid, removeLogin } from './plaid.ts';
import { readSnapTrade, SnapTradeError } from './snaptrade.ts';
import { gainsOf, lotState, startPositions, type Gains, type Lot, type Mark, type Position, type Trade } from './taxGains.ts';
import type { LotRow } from './taxSales.ts';
import { TAX_YEAR } from './tax.ts';

/** `mcp` is a brokerage's own connection, without a service in between. */
export type Source = 'snaptrade' | 'plaid' | 'mcp';
/** `consumerKey` is SnapTrade's word for the secret half; Plaid's secret is kept under the same name. */
export type LinkKey = { clientId: string; consumerKey: string };
/** One Plaid sign-in. Plaid's free plan allows 10 ever, so a token is saved before anything else can fail. */
export type Login = { id: string; token: string; name: string };
/** One account as read, before the sums. */
export type AccountRead = { id: string; name: string; type: string; trades: Trade[]; held: Map<string, Position> };
export type BrokerAccount = Gains & { id: string; name: string; /** Sales in a retirement account are not taxed. */ taxable: boolean; /** The same sums for the year before, to hold against the broker's own tax form. `unsure` is how many sales had no certain cost. Not part of any estimate. */ lastYear?: { shortCents: number; longCents: number; sales: number; unsure: number; withCost: number };
  /** `known`: positions whose tax lots are known. `lists`: lots added by hand. `off`: symbols in those lists that do not match the broker. */ lots?: { positions: number; known: number; off: string[]; lists: { day: string; count: number }[] } };
export type BrokerLink = { source: Source; asOf: string; accounts: BrokerAccount[]; logins: { id: string; name: string }[] };
type Stored = LinkKey & { asOf: string; accounts: BrokerAccount[]; logins?: Login[]; mcp?: McpAuth; /** What each account held when the year began, by account id. It cannot be read again later, so only Unlink removes it. */ starts?: Record<string, [symbol: string, units: number, cost: number | null, lots?: [day: string, units: number, each: number][]][]>;
  /** Tax lots added by hand, by account id: what was held when `day` ended. */ lists?: Record<string, { day: string; rows: LotRow[] }[]> };
/** The year's first trading day. Until then the start can still be corrected by a late figure. */
const SETTLED = `${TAX_YEAR}-01-04`;

const SOURCES: Source[] = ['snaptrade', 'plaid', 'mcp'];
export const sourceOf = (v: unknown): Source => { const s = SOURCES.find(x => x === (v ?? 'snaptrade')); if (!s) throw new BudgetError(400, 'unknown brokerage link'); return s; };
const RETIREMENT = /\b(ira|roth|rollover|sep|simple|401k?|403b?|457b?|hsa|529|pension|retirement|keogh)\b/i;

async function load(userId: number, source: Source): Promise<Stored | null> {
  try { const s = JSON.parse((await getSetting(userId, `budget.${source}`))?.value || 'null'); return s?.clientId && (s.consumerKey || s.mcp) ? s : null; } catch { return null; }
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
    if (e instanceof SnapTradeError || e instanceof PlaidError || e instanceof McpError) throw new BudgetError(502, e.message);
    throw e;
  }
});

function positionsOf(rows: readonly LotRow[]): Map<string, Position> {
  const held = new Map<string, Position & { lots: Lot[] }>();
  for (const [symbol, day, units, cost] of rows) {
    const p = held.get(symbol) ?? { units: 0, cost: 0, lots: [] };
    held.set(symbol, { units: p.units + units, cost: p.cost! + cost, lots: [...p.lots, { day, units, each: cost / units }] });
  }
  return held;
}

/** All or nothing: a half-read link would quietly lower the estimate. */
async function read(userId: number, source: Source, s: Stored): Promise<void> {
  const today = laDay(new Date()), taxable = (id: string, kind: string) => s.accounts.find(x => x.id === id)?.taxable ?? !RETIREMENT.test(kind.replace(/_/g, ' '));
  if (source === 'mcp') {
    const mcp = await renew(s.mcp!);
    if (mcp !== s.mcp) await store(userId, source, { ...s, mcp }); // the old token is dead now, whatever the read below does
    const own = (await ownGains(mcp, `${TAX_YEAR}-01-01`, today)) ?? [];
    return store(userId, source, { ...s, mcp, asOf: today, accounts: own.map(a => ({ ...a, taxable: taxable(a.id, a.name), interestCents: 0, unsure: [] })) });
  }
  const found = source === 'plaid' ? await readPlaid(s, s.logins ?? [], today) : await readSnapTrade(s);
  const starts = { ...s.starts };
  const accounts = found.map((a): BrokerAccount => {
    const kept = starts[a.id] && new Map(starts[a.id].map(([symbol, units, cost, lots]): [string, Position] => [symbol, { units, cost, ...(lots && { lots: lots.map(([day, n, each]): Lot => ({ day, units: n, each })) }) }]));
    const start = startPositions(kept ?? null, a.held, a.trades, TAX_YEAR, today, SETTLED), lists = s.lists?.[a.id] ?? [];
    if (start) starts[a.id] = [...start].map(([symbol, p]) => [symbol, p.units, p.cost, p.lots?.map(l => [l.day, l.units, l.each])]);
    const marks: Mark[] = [...(start ? [{ day: `${TAX_YEAR - 1}-12-31`, held: start, whole: true }] : []), ...lists.map(l => ({ day: l.day, held: positionsOf(l.rows) }))];
    const before = gainsOf(a.trades, a.held, TAX_YEAR - 1), sales = a.trades.filter(t => t.type === 'SELL' && t.day.startsWith(`${TAX_YEAR - 1}-`)).length;
    return {
      id: a.id, name: a.name, taxable: taxable(a.id, `${a.type} ${a.name}`), ...gainsOf(a.trades, a.held, TAX_YEAR, marks),
      lastYear: { shortCents: before.shortCents, longCents: before.longCents, sales, unsure: before.unsure.length, withCost: [...a.held.values()].filter(p => p.cost != null).length },
      lots: { ...lotState(a.trades, a.held, marks), lists: lists.map(l => ({ day: l.day, count: l.rows.length })) },
    };
  });
  await store(userId, source, { ...s, asOf: today, accounts, starts });
}

/** Reads every linked account again. With `key` it replaces the stored key, but only after that key has worked. */
export const syncBrokers = (userId: number, source: Source, key?: LinkKey): Promise<void> => locked(userId, source, async () => {
  if (!hasEncryptionKey()) throw new BudgetError(409, 'EXTENSION_DATA_KEY is not set, so the key cannot be stored safely.');
  const old = key ? await load(userId, source) : await need(userId, source);
  if (key && source === 'mcp') throw new BudgetError(400, 'this link has no key'); // it is made by signing in
  if (key && source === 'plaid') await linkToken(key, userId); // nothing to read yet, so this is the test of the key
  await read(userId, source, { asOf: '', accounts: [], ...old, ...key } as Stored);
});

/** Reads every link not read yet today, for everyone. A daily read keeps what was held at the start of the year right, and a brokerage's own connection from ending unused. */
export async function syncAllBrokers(): Promise<void> {
  const today = laDay(new Date());
  for (const { userId, key } of await prisma.setting.findMany({ where: { key: { in: SOURCES.map(s => `budget.${s}`) } }, select: { userId: true, key: true } })) {
    const source = key.slice('budget.'.length) as Source;
    if (userId == null || ((await load(userId, source))?.asOf ?? today) >= today) continue;
    await syncBrokers(userId, source).catch(e => console.error('[budget] daily read:', source, e instanceof BudgetError ? e.message : 'error'));
  }
}

export const setTaxable = (userId: number, source: Source, id: unknown, taxable: unknown): Promise<void> => locked(userId, source, async () => {
  const s = await load(userId, source), a = s?.accounts.find(x => x.id === id);
  if (!s || !a || typeof taxable !== 'boolean') throw new BudgetError(400, 'choose one of the linked accounts');
  a.taxable = taxable;
  await store(userId, source, s);
});

/** Tax lots typed or uploaded for one account, as held when `day` ended. A symbol in `rows` replaces what that day had for it; no rows at all removes the day. */
export const saveLots = (userId: number, source: Source, id: unknown, day: unknown, rows: unknown): Promise<void> => locked(userId, source, async () => {
  const s = await need(userId, source), today = laDay(new Date());
  if (typeof id !== 'string' || !s.accounts.some(a => a.id === id)) throw new BudgetError(400, 'choose one of the linked accounts');
  if (!isRealDay(day) || day > today) throw new BudgetError(400, 'the date cannot be after today');
  const ok = (r: unknown): r is LotRow => Array.isArray(r) && r.length === 4 && typeof r[0] === 'string' && /^\S{1,30}$/.test(r[0]) && isRealDay(r[1]) && r[1] <= day && Number.isFinite(r[2]) && r[2] > 0 && Number.isFinite(r[3]) && r[3] >= 0;
  if (!Array.isArray(rows) || rows.length > 20_000 || !rows.every(ok)) throw new BudgetError(400, 'each lot needs a symbol, a purchase date no later than the date above, the shares and the cost');
  const old = s.lists?.[id] ?? [], named = new Set(rows.map(r => r[0]));
  const now = rows.length ? [...(old.find(l => l.day === day)?.rows ?? []).filter(r => !named.has(r[0])), ...rows] : [];
  const lists = [...old.filter(l => l.day !== day), ...(now.length ? [{ day, rows: now }] : [])].sort((a, b) => a.day.localeCompare(b.day));
  const next = { ...s, lists: { ...s.lists, [id]: lists } };
  await store(userId, source, next); // first, so a failed read does not lose what was typed
  await read(userId, source, next);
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

const PENDING = 'budget.mcp.pending', PUBLIC_ORIGIN = 'public_origin', MCP_PATH = '/api/budget/tax/brokers/mcp';
/**
 * Starts a sign-in at the brokerage itself, or renews the one there is when no address is given. Answers with the page to open.
 * `origin` is the address the tracker is open at. Brokerages refuse a plain http way back, other than to this computer, so a
 * sign-in from a local http address comes back through the tracker's https one, which hands it on (see mcpHome).
 */
export const startMcp = (userId: number, url: unknown, origin: string): Promise<string> => locked(userId, 'mcp', async () => {
  if (!hasEncryptionKey()) throw new BudgetError(409, 'EXTENSION_DATA_KEY is not set, so the sign-in cannot be stored safely.');
  const { protocol, hostname } = new URL(origin), direct = protocol === 'https:' || hostname === 'localhost';
  const front = direct ? origin : (await getSetting(userId, PUBLIC_ORIGIN))?.value;
  if (!front) throw new BudgetError(409, 'A brokerage only sends you back to a secure page. Sign in once with the tracker open at its https address. After that this address works too.');
  const { pending, go } = await begin(url || (await need(userId, 'mcp')).mcp!.url, front + MCP_PATH + (direct ? '' : '/back'));
  await upsertSetting(userId, PENDING, JSON.stringify(direct ? pending : { ...pending, home: origin }));
  if (protocol === 'https:') await upsertSetting(userId, PUBLIC_ORIGIN, origin);
  return go;
});
/** Where to hand on a sign-in that came back through the https address. Only ever an address a signed-in person started from. */
export async function mcpHome(state: string | null): Promise<string | null> {
  if (!state) return null;
  for (const { userId } of await prisma.setting.findMany({ where: { key: PENDING }, select: { userId: true } })) {
    const p: McpPending | null = JSON.parse((await getSetting(userId, PENDING))?.value || 'null');
    if (p?.home && p.state === state) return p.home + MCP_PATH;
  }
  return null;
}
/** The browser is back from the brokerage. `state` has to be the one this person's own sign-in started with. */
export const finishMcp = (userId: number, state: string | null, code: string | null): Promise<void> => locked(userId, 'mcp', async () => {
  const p: McpPending | null = JSON.parse((await getSetting(userId, PENDING))?.value || 'null');
  if (!p || !state || p.state !== state || !code) throw new BudgetError(400, 'That sign-in did not finish. Go back to Budget, open Taxes and try again.');
  await prisma.setting.deleteMany({ where: { userId, key: PENDING } }); // a code works once
  const auth = await finish(p, code), old = await load(userId, 'mcp');
  await store(userId, 'mcp', { asOf: '', accounts: [], ...old, clientId: auth.clientId, consumerKey: '', mcp: auth });
});
/** The brokerage's own description of what it can answer: names and field lists, no account data. */
export const describeMcp = (userId: number): Promise<(McpTool & { fields?: unknown })[]> => locked(userId, 'mcp', async () => {
  const s = await need(userId, 'mcp'), auth = await renew(s.mcp!);
  if (auth !== s.mcp) await store(userId, 'mcp', { ...s, mcp: auth });
  return Promise.all((await listTools(auth)).map(async t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, outputSchema: t.outputSchema, fields: await fieldList(auth, t) })));
});

/** Forgets the key and the figures, and for Plaid also ends its access to each login. */
export const unlinkBrokers = (userId: number, source: Source): Promise<void> => locked(userId, source, async () => {
  const s = await load(userId, source);
  if (s?.mcp) await revoke(s.mcp).catch(() => {}); // it also ends by itself when unused, so a failure here must not keep the link
  for (const l of s?.logins ?? []) await removeLogin(s!, l).catch(e => {
    // Already ended on Plaid's side, or the key is dead: there is nothing left to end, and the link must still be removable.
    if (!(e instanceof PlaidError) || !['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN', 'INVALID_API_KEYS'].includes(e.code)) throw e;
  });
  await prisma.setting.deleteMany({ where: { userId, key: `budget.${source}` } });
});
