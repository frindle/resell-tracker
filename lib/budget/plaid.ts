// Read-only Plaid client for investment accounts (plaid.com/docs/api/products/investments). Only the calls below exist: sign in, read, remove.
import type { AccountRead, LinkKey, Login } from './taxBrokers.ts';
import { addHeld, readLots, tradeDay, type Position, type Trade } from './taxGains.ts';

/** `code` is Plaid's own, for the few a person can act on. */
export class PlaidError extends Error { code: string; constructor(message: string, code = '') { super(message); this.name = 'PlaidError'; this.code = code; } }

const SAY: Record<string, string> = {
  INVALID_API_KEYS: 'Plaid did not accept that key. Use the client ID and the Production secret.',
  UNAUTHORIZED_ENVIRONMENT: 'Plaid has not approved this account for real data yet.',
  ITEM_LOGIN_REQUIRED: 'needs you to sign in again. Choose "Sign in again" next to it.',
  PRODUCT_NOT_READY: 'is still being read by Plaid. Try again in a few minutes.',
  RATE_LIMIT_EXCEEDED: 'Plaid is asking for a pause. Try again in a few minutes.',
};
type Json = Record<string, unknown>;

async function post(key: LinkKey, path: string, body: Json): Promise<Json> {
  const r = await fetch(`https://production.plaid.com${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ client_id: key.clientId, secret: key.consumerKey, ...body }),
  }).catch(() => { throw new PlaidError('Plaid did not answer. Try again in a few minutes.'); });
  const data = (await r.json().catch(() => null)) as Json | null;
  if (r.ok && data) return data;
  const code = typeof data?.error_code === 'string' ? data.error_code : '';
  throw new PlaidError(SAY[code] ?? `Plaid could not do that (${/^[A-Z_]{1,60}$/.test(code) ? code : r.status}). Try again later.`, code);
}

const rows = (v: unknown) => { if (!Array.isArray(v)) throw new PlaidError('Plaid sent something this app cannot read.'); return v as Json[]; };
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Starts a sign-in window. With `login` it repairs that login, which does not use up one of the plan's logins. */
export async function linkToken(key: LinkKey, userId: number, login?: Login): Promise<string> {
  return str((await post(key, '/link/token/create', {
    client_name: 'Budget', language: 'en', country_codes: ['US'], user: { client_user_id: `user-${userId}` },
    ...(login ? { access_token: login.token } : { products: ['investments'] }),
  })).link_token);
}

export async function exchange(key: LinkKey, publicToken: string): Promise<{ id: string; token: string }> {
  const r = await post(key, '/item/public_token/exchange', { public_token: publicToken });
  return { id: str(r.item_id), token: str(r.access_token) };
}

export const removeLogin = (key: LinkKey, login: Login) => post(key, '/item/remove', { access_token: login.token });

const INCOME: Record<string, string> = {
  dividend: 'DIVIDEND', 'qualified dividend': 'DIVIDEND', 'non-qualified dividend': 'DIVIDEND', interest: 'INTEREST',
  'long-term capital gain': 'CAPITAL_GAINS_LONG', 'short-term capital gain': 'CAPITAL_GAINS_SHORT', 'unqualified gain': 'CAPITAL_GAINS_SHORT',
};
/** Anything else that moves shares counts as a transfer, which makes that symbol's sales unsure. */
const typeOf = (type: string, subtype: string) => (type === 'buy' && subtype !== 'buy to cover' ? 'BUY' : type === 'sell' ? 'SELL' : type === 'cash' ? INCOME[subtype] ?? 'CASH' : type === 'fee' ? 'FEE' : 'TRANSFER');

export async function readPlaid(key: LinkKey, logins: readonly Login[], today: string): Promise<AccountRead[]> {
  const out: AccountRead[] = [];
  for (const login of logins) {
    try { out.push(...(await readLogin(key, login, today))); } catch (e) {
      if (e instanceof PlaidError && ['ITEM_LOGIN_REQUIRED', 'PRODUCT_NOT_READY'].includes(e.code)) throw new PlaidError(`${login.name} ${e.message}`, e.code);
      throw e;
    }
  }
  return out;
}

async function readLogin(key: LinkKey, login: Login, today: string): Promise<AccountRead[]> {
  const held = await post(key, '/investments/holdings/get', { access_token: login.token });
  const securities = new Map<string, Json>(), moves: Json[] = [];
  const know = (v: unknown) => { for (const s of rows(v)) securities.set(str(s.security_id), s); };
  know(held.securities);
  for (let total = 1; moves.length < total;) {
    const page = await post(key, '/investments/transactions/get', { access_token: login.token, start_date: `${Number(today.slice(0, 4)) - 2}${today.slice(4).replace('02-29', '02-28')}`, end_date: today, options: { count: 500, offset: moves.length } });
    const data = rows(page.investment_transactions);
    know(page.securities); moves.push(...data); total = num(page.total_investment_transactions);
    // A short read would look like missing purchases, so it is an error, not a partial answer.
    if (!data.length && moves.length < total) throw new PlaidError('Plaid stopped before the end of the trade list. Try again later.');
  }
  const symbolOf = (id: unknown) => { const s = securities.get(str(id)); return s ? str(s.ticker_symbol) || str(s.name) || str(id) : null; };
  const isCash = (id: unknown) => { const s = securities.get(str(id)); return s?.is_cash_equivalent === true || s?.type === 'cash'; };

  return rows(held.accounts).filter(a => a.type === 'investment').map(a => {
    const positions = new Map<string, Position>();
    for (const h of rows(held.holdings)) { const s = symbolOf(h.security_id); if (h.account_id === a.account_id && s) addHeld(positions, s, num(h.quantity), typeof h.cost_basis === 'number' ? h.cost_basis : null, readLots(h.tax_lots, num(h.quantity))); }
    const trades = moves.filter(t => t.account_id === a.account_id).map((t): Trade => {
      const day = tradeDay(t.transaction_datetime) || tradeDay(t.date); // `date` is often when it settled, which can be next year
      if (!day) throw new PlaidError('Plaid sent a trade without a date.');
      const type = typeOf(str(t.type), str(t.subtype));
      return {
        // Money moving in or out of a cash fund is not a sale.
        type: isCash(t.security_id) && ['BUY', 'SELL', 'TRANSFER'].includes(type) ? 'CASH' : type, day, symbol: symbolOf(t.security_id),
        kind: securities.get(str(t.security_id))?.type === 'derivative' ? 'option' : null, units: num(t.quantity), amount: -num(t.amount), usd: str(t.iso_currency_code) === 'USD', // Plaid shows money in as negative
      };
    });
    return { id: str(a.account_id), name: [login.name, str(a.name), str(a.mask)].filter(Boolean).join(' '), type: str(a.subtype), trades, held: positions };
  });
}
