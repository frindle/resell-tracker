// Read-only SnapTrade client for a Personal API key (docs.snaptrade.com/docs/request-signatures). It only ever sends GETs: no trading call exists here.
import crypto from 'node:crypto';
import { laDay } from '../books/dates.ts';
import type { AccountRead, LinkKey } from './taxBrokers.ts';
import { addHeld, type Position, type Trade } from './taxGains.ts';

export class SnapTradeError extends Error { constructor(message: string) { super(message); this.name = 'SnapTradeError'; } }

const BASE = 'https://api.snaptrade.com';

/** The signed text is {content, path, query} with sorted keys and no spaces, which is the order written here. */
export const signature = (consumerKey: string, path: string, query: string) =>
  crypto.createHmac('sha256', consumerKey).update(JSON.stringify({ content: null, path, query })).digest('base64');

async function get(key: LinkKey, path: string, params: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({ ...params, clientId: key.clientId, timestamp: String(Math.floor(Date.now() / 1000)) }).toString();
  const r = await fetch(`${BASE}${path}?${query}`, { headers: { Signature: signature(key.consumerKey, path, query) }, signal: AbortSignal.timeout(30_000) })
    .catch(() => { throw new SnapTradeError('SnapTrade did not answer. Try again in a few minutes.'); });
  if (r.status === 401 || r.status === 403) throw new SnapTradeError('SnapTrade did not accept that key. Check both parts and try again.');
  if (r.status === 429) throw new SnapTradeError('SnapTrade is asking for a pause. Try again in a few minutes.');
  const body = r.ok ? await r.json().catch(() => null) : null;
  if (!body || typeof body !== 'object') throw new SnapTradeError(`SnapTrade could not send the data (${r.status}). Try again later.`);
  return body as Record<string, unknown>;
}

const rows = (v: unknown) => { if (!Array.isArray(v)) throw new SnapTradeError('SnapTrade sent something this app cannot read.'); return v as Record<string, unknown>[]; };
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
const inst = (v: unknown) => { const i = (v ?? {}) as Record<string, unknown>; return { kind: str(i.kind) || null, symbol: str(i.symbol) || str(i.id) || null }; };

export async function readSnapTrade(key: LinkKey): Promise<AccountRead[]> {
  const accounts = rows((await get(key, '/accounts/all')).results).filter(a => a.kind === 'investment' && a.is_paper !== true && str(a.id))
    .map(a => ({ id: str(a.id), name: [str(a.display_name) || 'Account', str(a.masked_account_number).slice(-4)].filter(Boolean).join(' '), type: str(a.raw_type) }));
  const out: AccountRead[] = [];
  for (const a of accounts) out.push({ ...a, trades: await listTrades(key, a.id), held: await listHeld(key, a.id) });
  return out;
}

async function listHeld(key: LinkKey, accountId: string): Promise<Map<string, Position>> {
  const held = new Map<string, Position>();
  for (const p of rows((await get(key, `/accounts/${encodeURIComponent(accountId)}/positions/all`)).results)) {
    const { symbol } = inst(p.instrument);
    if (symbol) addHeld(held, symbol, num(p.units), p.cost_basis == null ? null : num(p.units) * num(p.cost_basis), Array.isArray(p.tax_lots) ? p.tax_lots.length : 0); // theirs is per share
  }
  return held;
}

async function listTrades(key: LinkKey, accountId: string): Promise<Trade[]> {
  const out: Trade[] = [];
  for (let offset = 0; ;) {
    const page = await get(key, `/accounts/${encodeURIComponent(accountId)}/transactions`, { offset: String(offset), limit: '1000' }), data = rows(page.data);
    for (const t of data) {
      const date = str(t.date), at = new Date(date);
      if (Number.isNaN(at.getTime())) throw new SnapTradeError('SnapTrade sent a trade without a date.');
      const priced = t.priced_in as Record<string, unknown> | null;
      out.push({
        type: str(t.type), ...inst(t.instrument), units: num(t.units), amount: num(t.amount),
        day: /T00:00:00(\.0+)?Z?$/.test(date) ? date.slice(0, 10) : laDay(at), // midnight means the broker gave only a date
        usd: !priced || [priced.code, priced.symbol].includes('USD'),
      });
    }
    offset += data.length;
    const total = num((page.pagination as Record<string, unknown> | undefined)?.total);
    if (offset >= total) return out;
    // A short read would look like missing purchases, so it is an error, not a partial answer.
    if (!data.length || offset > 200_000) throw new SnapTradeError('SnapTrade stopped before the end of the trade list. Try again later.');
  }
}
