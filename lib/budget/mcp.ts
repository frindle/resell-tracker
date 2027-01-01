// A brokerage's own read-only connection, the kind it offers to AI apps (MCP, modelcontextprotocol.io). Used here as a plain data feed: no AI is involved.
// Sign-in is OAuth with PKCE: the person approves it on the brokerage's own site, and only tokens come back.
import crypto from 'node:crypto';

export class McpError extends Error { constructor(message: string) { super(message); this.name = 'McpError'; } }
export type McpAuth = { url: string; clientId: string; tokenUrl: string; revokeUrl: string | null; access: string; refresh: string | null; /** ms since 1970 */ expires: number };
/** A sign-in that has started and not come back yet. */
export type McpPending = Pick<McpAuth, 'url' | 'clientId' | 'tokenUrl' | 'revokeUrl'> & { state: string; verifier: string; redirect: string; /** The address the person had the tracker open at, when that is not the one in `redirect`. */ home?: string };
type Json = Record<string, unknown>;
const VERSION = '2025-06-18';

/** Every address has to be a public https one: they come from what the person typed and from that server's answers. */
function web(v: unknown, what: string): string {
  let u: URL;
  try { u = new URL(String(v)); } catch { throw new McpError(`${what} is not a web address.`); }
  if (u.protocol !== 'https:' || u.username || !/\.[a-z]{2,}$/i.test(u.hostname) || /\.(local|internal|lan|home|arpa)$/i.test(u.hostname)) throw new McpError(`${what} has to be a public https address.`);
  return u.href;
}
async function ask(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; text: string; type: string }> {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000), ...init }).catch(() => { throw new McpError('The brokerage did not answer. Try again in a few minutes.'); });
  return { ok: r.ok, status: r.status, text: await r.text(), type: r.headers.get('content-type') ?? '' };
}
const parse = (s: string): Json | null => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
/** Where a server describes itself: the well-known name goes between the host and the path. */
const described = (url: string, name: string) => { const u = new URL(url); return `${u.origin}/.well-known/${name}${u.pathname.replace(/\/$/, '')}`; };

/** Finds the brokerage's sign-in page and registers this app with it. `go` is where to send the browser. */
export async function begin(typed: unknown, redirect: string): Promise<{ pending: McpPending; go: string }> {
  const url = web(typed, 'That'), none = new McpError('That address does not offer a sign-in this app can use.');
  const about = parse((await ask(described(url, 'oauth-protected-resource'))).text), server = (about?.authorization_servers as unknown[] | undefined)?.[0];
  if (!server) throw none;
  const meta = parse((await ask(described(web(server, 'The sign-in server'), 'oauth-authorization-server'))).text);
  if (!meta?.registration_endpoint || !(meta.code_challenge_methods_supported as string[] | undefined)?.includes('S256')) throw none;
  const authorize = new URL(web(meta.authorization_endpoint, 'The sign-in page')), tokenUrl = web(meta.token_endpoint, 'The sign-in server');
  const made = await ask(web(meta.registration_endpoint, 'The sign-in server'), json({ client_name: 'Budget taxes', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }));
  const said = parse(made.text), clientId = said?.client_id;
  if (!made.ok || typeof clientId !== 'string') throw new McpError(`The brokerage did not let this app register (${made.status}). ${String(said?.error_description ?? said?.error ?? '').slice(0, 200)}`.trim());
  const state = crypto.randomBytes(24).toString('base64url'), verifier = crypto.randomBytes(48).toString('base64url');
  const q = { response_type: 'code', client_id: clientId, redirect_uri: redirect, state, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: url };
  for (const [k, v] of Object.entries(q)) authorize.searchParams.set(k, v);
  return { pending: { url, clientId, tokenUrl, revokeUrl: meta.revocation_endpoint ? web(meta.revocation_endpoint, 'The sign-in server') : null, state, verifier, redirect }, go: authorize.href };
}

async function token(at: Pick<McpAuth, 'url' | 'clientId' | 'tokenUrl' | 'revokeUrl'>, form: Record<string, string>, old: string | null): Promise<McpAuth> {
  const r = await ask(at.tokenUrl, { method: 'POST', headers: { Accept: 'application/json' }, body: new URLSearchParams({ client_id: at.clientId, resource: at.url, ...form }) });
  const t = parse(r.text);
  if (!r.ok || typeof t?.access_token !== 'string') throw new McpError(r.status >= 500 ? 'The brokerage did not answer. Try again in a few minutes.' : 'The brokerage needs you to sign in again.');
  return { url: at.url, clientId: at.clientId, tokenUrl: at.tokenUrl, revokeUrl: at.revokeUrl, access: t.access_token, refresh: typeof t.refresh_token === 'string' ? t.refresh_token : old, expires: Date.now() + (Number(t.expires_in) || 3600) * 1000 };
}
/** The browser came back with a code. */
export const finish = (p: McpPending, code: string): Promise<McpAuth> => token(p, { grant_type: 'authorization_code', code, redirect_uri: p.redirect, code_verifier: p.verifier }, null);
/** The same sign-in, renewed when it is about to run out. A new refresh token replaces the old one, so the caller has to save the result before using it. */
export async function renew(a: McpAuth): Promise<McpAuth> {
  if (a.expires > Date.now() + 120_000) return a;
  if (!a.refresh) throw new McpError('The brokerage needs you to sign in again.');
  return token(a, { grant_type: 'refresh_token', refresh_token: a.refresh }, a.refresh);
}
export async function revoke(a: McpAuth): Promise<void> {
  if (a.revokeUrl) await ask(a.revokeUrl, { method: 'POST', body: new URLSearchParams({ client_id: a.clientId, token: a.refresh ?? a.access }) });
}

/** One request. The answer comes as JSON, or as an event stream that holds the same JSON. */
async function rpc(a: McpAuth, method: string, params: Json): Promise<Json> {
  const r = await ask(a.url, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${a.access}`, 'MCP-Protocol-Version': VERSION },
  });
  if (r.status === 401) throw new McpError('The brokerage needs you to sign in again.');
  const found = r.type.includes('text/event-stream') ? r.text.split(/\r?\n\r?\n/).map(e => parse(e.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'))).find(m => m && m.id === 1) : parse(r.text);
  const error = (found?.error as Json | undefined)?.code;
  if (!r.ok || !found?.result) throw new McpError(`The brokerage could not do that (${typeof error === 'number' ? error : r.status}). Try again later.`);
  return found.result as Json;
}

export type McpTool = { name: string; description?: string; inputSchema?: unknown; outputSchema?: unknown };
export async function listTools(a: McpAuth): Promise<McpTool[]> {
  const out: McpTool[] = [];
  for (let cursor: unknown, n = 0; n < 20; n++) {
    const page = await rpc(a, 'tools/list', cursor ? { cursor } : {});
    out.push(...((page.tools ?? []) as McpTool[]));
    if (!(cursor = page.nextCursor)) break;
  }
  return out;
}
/** Some servers keep their field list behind a tool that takes no input. Goes by the tool's name, because any other tool may answer with account data. */
export async function fieldList(a: McpAuth, t: McpTool): Promise<unknown> {
  const input = (t.inputSchema as { properties?: object } | undefined)?.properties ?? {};
  if (!/_(options|schema)$/.test(t.name) || Object.keys(input).length) return undefined;
  const text = await call(a, t.name, {});
  return parse(text) ?? text;
}
async function call(a: McpAuth, name: string, args: Json): Promise<string> {
  return ((await rpc(a, 'tools/call', { name, arguments: args })).content as { text?: string }[] | undefined)?.map(c => c.text ?? '').join('\n') ?? '';
}

/** One account's year as the brokerage itself works it out. */
export type OwnGains = { id: string; name: string; shortCents: number; longCents: number; dividendsCents: number };
const OWN_GAINS = `query($from: Date!, $to: Date!) { user { clearingAccounts { id externalClearingAccountId
  realizedLotsSummary(input: { fromDate: $from, toDate: $to }) { shortTermGains longTermGains shortTermAllowedLosses longTermAllowedLosses }
  dividendSummary(input: { fromDate: $from, toDate: $to }) { qualifiedAmount nonQualifiedAmount paymentInLieuAmount moneyMarketAmount unclassifiedAmount }
} } }`;
/** Null when this brokerage has no query tool. All or nothing: an answer with any error in it is refused, because a missing account would quietly lower the estimate. */
export async function ownGains(a: McpAuth, from: string, to: string): Promise<OwnGains[] | null> {
  const tool = (await listTools(a)).find(t => /^retrieve_\w+_account_data$/.test(t.name));
  if (!tool) return null;
  const said = parse(await call(a, tool.name, { query: OWN_GAINS, variables: { from, to } })), user = ((said?.data ?? said) as Json | null)?.user as Json | null | undefined;
  const errors = said?.errors as { message?: string }[] | undefined;
  if (errors?.length || !user) throw new McpError(`The brokerage did not give this year's figures. ${String(errors?.[0]?.message ?? '').slice(0, 200)}`.trim());
  // Null means there were none. Anything else has to be a number.
  const sum = (o: unknown, plus: string[], minus: string[] = []) => {
    if (o == null) return 0;
    const at = (k: string) => { const v = (o as Json)[k], n = Number(v); if (v == null || v === '' || !Number.isFinite(n)) throw new McpError("The brokerage did not give this year's figures in a form this page can read."); return n; };
    return Math.round((plus.reduce((s, k) => s + at(k), 0) - minus.reduce((s, k) => s + at(k), 0)) * 100);
  };
  return ((user.clearingAccounts ?? []) as Json[]).map(c => ({
    id: String(c.id), name: `${new URL(a.url).hostname} ...${String(c.externalClearingAccountId).slice(-4)}`,
    // Allowed losses are what is left after wash sales inside that account.
    shortCents: sum(c.realizedLotsSummary, ['shortTermGains'], ['shortTermAllowedLosses']), longCents: sum(c.realizedLotsSummary, ['longTermGains'], ['longTermAllowedLosses']),
    dividendsCents: sum(c.dividendSummary, ['qualifiedAmount', 'nonQualifiedAmount', 'paymentInLieuAmount', 'moneyMarketAmount', 'unclassifiedAmount']),
  }));
}
