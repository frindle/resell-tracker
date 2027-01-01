// The brokerage link against a real SQLite file and a made-up SnapTrade and Plaid: signing, paging, storage, and what reaches the page.
// Run with `npm run test:budget-db`. All data is made up.
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-brokers-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { taxView, saveTaxInput } = await import('./taxService.ts');
const { syncAllBrokers } = await import('./taxBrokers.ts');
const { EMPTY_TAX } = await import('./tax.ts');
const { maskSettings } = await import('../settingsMask.ts');
const { POST, PATCH, PUT, DELETE } = await import('../../app/api/budget/tax/brokers/route.ts');
const plaid = await import('../../app/api/budget/tax/brokers/plaid/route.ts');
const mcp = await import('../../app/api/budget/tax/brokers/mcp/route.ts');
const mcpBack = await import('../../app/api/budget/tax/brokers/mcp/back/route.ts');
const realFetch = globalThis.fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const KEY = { clientId: 'made-up-client', consumerKey: 'made-up-secret' };
const abc = { kind: 'stock', id: '1', symbol: 'ABC' };
const trade = (type: string, date: string, units: string, amount: string) => ({ type, date, units, amount, instrument: abc, priced_in: { kind: 'cash', code: 'USD' } });
type Row = Record<string, unknown>;
let accounts: Row[], trades: Record<string, Row[]>, positions: Row[], pageSize: number, fail: number | null, calls: string[];
beforeEach(() => {
  accounts = [{ kind: 'investment', id: 'a1', display_name: 'Individual', masked_account_number: '****1111', raw_type: 'Margin' }, { kind: 'investment', id: 'a2', display_name: 'Mine', masked_account_number: '****2222', raw_type: 'TRADITIONAL_IRA' },
    { kind: 'deposit', id: 'a3', display_name: 'Checking' }, { kind: 'investment', id: 'a4', is_paper: true }];
  const both = [trade('SELL', '2027-02-02T00:00:00Z', '-1', '150'), trade('BUY', '2027-01-06T01:30:00Z', '1', '-100')];
  trades = { a1: both, a2: both }; positions = []; pageSize = 1000; fail = null; calls = [];
});
// A made-up Plaid: money in is negative, and pages hold 500.
let moves: Row[], held: Row[], plaidCalls: [string, Row][], refuse: string | null;
const move = (type: string, subtype: string, date: string, quantity: number, amount: number, security_id: string | null = 's1') => ({ account_id: 'p1', type, subtype, date, quantity, amount, security_id, iso_currency_code: 'USD' });
beforeEach(() => { moves = []; held = []; plaidCalls = []; refuse = null; });
function plaidAnswer(route: string, body: Row): Response {
  plaidCalls.push([route, body]);
  if (body.client_id !== 'pc' || body.secret !== 'made-up-plaid-secret') return Response.json({ error_code: 'INVALID_API_KEYS' }, { status: 400 });
  if (refuse && route.startsWith('/investments')) return Response.json({ error_code: refuse, error_message: 'x' }, { status: 400 });
  const securities = [{ security_id: 's1', ticker_symbol: 'ABC', type: 'equity' }, { security_id: 's2', ticker_symbol: 'CASHY', type: 'mutual fund', is_cash_equivalent: true }];
  if (route === '/link/token/create') return Response.json({ link_token: 'link-1' });
  if (route === '/item/public_token/exchange') return Response.json({ item_id: `item-${body.public_token}`, access_token: 'made-up-access-token' });
  if (route === '/item/remove') return Response.json({});
  if (route === '/investments/holdings/get') return Response.json({ accounts: [{ account_id: 'p1', type: 'investment', subtype: 'brokerage', name: 'Index', mask: '3333' }, { account_id: 'p2', type: 'depository', name: 'Cash' }], holdings: held, securities });
  const { offset, count } = body.options as { offset: number; count: number };
  return Response.json({ investment_transactions: moves.slice(offset, offset + count), total_investment_transactions: moves.length, securities });
}
// A made-up brokerage with its own connection.
let figures: unknown = null, asked: { query: string; variables: unknown } | null = null;
let signIn: { challenge: string; codes: number; refresh: string; lastForm: URLSearchParams | null };
beforeEach(() => { figures = asked = null; signIn = { challenge: '', codes: 0, refresh: 'made-up-refresh-1', lastForm: null }; });
function mcpAnswer(u: URL, init?: { headers?: Record<string, string>; body?: unknown }): Response {
  const site = 'https://broker.example.com';
  if (u.pathname === '/.well-known/oauth-protected-resource/mcp') return Response.json({ resource: `${site}/mcp`, authorization_servers: [site] });
  if (u.pathname === '/.well-known/oauth-authorization-server') return Response.json({ authorization_endpoint: `${site}/authorize`, token_endpoint: `${site}/token`, registration_endpoint: `${site}/register`, revocation_endpoint: `${site}/revoke`, code_challenge_methods_supported: ['S256'] });
  if (u.pathname === '/register') return Response.json({ client_id: 'made-up-app' }, { status: 201 });
  if (u.pathname === '/revoke') { signIn.lastForm = init!.body as URLSearchParams; return new Response(null, { status: 200 }); }
  if (u.pathname === '/token') {
    const f = signIn.lastForm = init!.body as URLSearchParams;
    const ok = f.get('grant_type') === 'refresh_token' ? f.get('refresh_token') === signIn.refresh : f.get('code') === 'good' && crypto.createHash('sha256').update(f.get('code_verifier')!).digest('base64url') === signIn.challenge;
    if (!ok) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    signIn.refresh = `made-up-refresh-${++signIn.codes + 1}`;
    return Response.json({ access_token: `made-up-access-${signIn.codes}`, refresh_token: signIn.refresh, expires_in: 60 });
  }
  if (init?.headers?.Authorization !== `Bearer made-up-access-${signIn.codes}`) return new Response('no', { status: 401 });
  const m = JSON.parse(String(init.body)), answer = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
  if (m.method === 'tools/list' && figures) return new Response(answer({ tools: [{ name: 'retrieve_made_up_account_data', inputSchema: { properties: { query: {} } } }] }));
  if (m.method === 'tools/list') return new Response(`event: message\ndata: ${answer({ tools: [{ name: 'lots', description: 'Open lots', _meta: {} }, { name: 'get_data_options', inputSchema: { properties: {} } }, { name: 'one_schema', inputSchema: { properties: { account: {} } } }] })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
  if (m.method === 'tools/call' && m.params.name === 'retrieve_made_up_account_data') { asked = m.params.arguments; return new Response(answer({ content: [{ type: 'text', text: JSON.stringify(figures) }] })); }
  if (m.method === 'tools/call' && m.params.name === 'get_data_options') return new Response(answer({ content: [{ type: 'text', text: '{"lot":["made_up_cost"]}' }] }));
  return new Response('{}', { status: 404 });
}
globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string>; method?: string; body?: string }) => {
  const u = new URL(String(input)), q = u.search.slice(1);
  if (u.hostname === 'broker.example.com') return mcpAnswer(u, init);
  if (u.hostname === 'production.plaid.com') return plaidAnswer(u.pathname, JSON.parse(String(init?.body)));
  calls.push(u.pathname);
  assert.equal(u.origin, 'https://api.snaptrade.com');
  assert.equal(init?.method ?? 'GET', 'GET', 'nothing but reads');
  if (fail) return new Response('{}', { status: fail });
  const want = crypto.createHmac('sha256', KEY.consumerKey).update(`{"content":null,"path":"${u.pathname}","query":"${q}"}`).digest('base64');
  if (u.searchParams.get('clientId') !== KEY.clientId || init?.headers?.Signature !== want) return new Response('{}', { status: 401 });
  if (u.pathname === '/accounts/all') return Response.json({ results: accounts });
  const [, , id, what] = u.pathname.split('/');
  if (what === 'positions') return Response.json({ results: positions });
  const from = Number(u.searchParams.get('offset'));
  return Response.json({ data: trades[id].slice(from, from + pageSize), pagination: { offset: from, limit: pageSize, total: trades[id].length } });
}) as typeof fetch;

const del = (source: string) => new Request(`http://internal.invalid/api/budget/tax/brokers?source=${source}`, { method: 'DELETE' }) as never;
let n = 0;
const user = async () => { const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id; await upsertSetting(id, 'budget.enabled', 'true'); (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(id) }; return id; };
const req = (body: unknown) => new Request('http://internal.invalid/api/budget/tax/brokers', { method: 'POST', body: JSON.stringify(body) }) as never;
const stored = async (u: number) => (await prisma.setting.findFirst({ where: { userId: u, key: 'budget.snaptrade' } }))?.value;

test('linking reads every page, counts taxable accounts only, and never shows the key', async () => {
  const u = await user();
  pageSize = 1;
  const r = await POST(req(KEY)), body = await r.text(), view = JSON.parse(body);
  assert.equal(r.status, 200);
  assert.deepEqual(view.brokers[0].accounts.map((a: Row) => [a.name, a.taxable, a.shortCents, a.unsure]), [['Individual 1111', true, 5_000, []], ['Mine 2222', false, 5_000, []]]);
  assert.ok(!body.includes(KEY.consumerKey) && !body.includes(KEY.clientId));
  const raw = (await stored(u))!;
  assert.ok(raw.startsWith('v1:') && !raw.includes('ABC'), 'stored encrypted');
  assert.ok(!JSON.stringify(maskSettings(await prisma.setting.findMany({ where: { userId: u } }))).includes(KEY.consumerKey));

  await saveTaxInput(u, { ...EMPTY_TAX, interestCents: 200 });
  const gains = async () => (await taxView(u, new Date('2027-04-10T20:00:00Z'))).estimate!.year.gainsCents;
  assert.equal(await gains(), 5_000);
  assert.equal((await PATCH(req({ id: 'a2', taxable: true }))).status, 200);
  assert.equal(await gains(), 10_000);
  assert.equal((await POST(req({}))).status, 200);
  assert.equal(await gains(), 10_000, 'reading again keeps the choice');
  assert.deepEqual((await taxView(u)).input.sales, [], 'the form stays as typed');
  assert.equal((await DELETE(del('snaptrade'))).status, 200);
  assert.deepEqual([await stored(u), (await taxView(u)).brokers], [undefined, []]);
});

test('a wrong key, a half key or a failed read changes nothing', async () => {
  const u = await user();
  assert.equal((await POST(req({}))).status, 400, 'nothing linked yet');
  assert.equal((await POST(req({ clientId: 'x' }))).status, 400);
  assert.equal((await POST(req({ ...KEY, consumerKey: 'wrong' }))).status, 502);
  assert.equal(await stored(u), undefined);
  assert.equal((await POST(req(KEY))).status, 200);
  const before = await stored(u);
  fail = 500;
  assert.equal((await POST(req({}))).status, 502);
  fail = null;
  trades.a2 = [{ ...trade('BUY', 'soon', '1', '-1') }];
  assert.equal((await POST(req({}))).status, 502, 'one unreadable account stops the whole read');
  assert.equal((await PATCH(req({ id: 'nope', taxable: true }))).status, 400);
  assert.equal(await stored(u), before);
  await user();
  assert.equal((await PATCH(req({ id: 'a1', taxable: false }))).status, 400, 'another user has no such account');
});

test('the cost at the start of the year is kept, so a later sale works out without its purchase', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-02T20:00:00Z') });
  const u = await user(), row = (units: string, cost_basis: string) => ({ instrument: abc, units, cost_basis });
  const seen = async (r: Response) => { const text = await r.text(); assert.ok(!text.includes('starts')); return (JSON.parse(text).brokers[0].accounts as Row[]).map(a => [a.shortCents, a.longCents, (a.unsure as Row[]).length]); };
  trades = { a1: [], a2: [] }; positions = [row('10', '20')]; // $20 each, $200 in all
  assert.deepEqual(await seen(await POST(req(KEY))), [[0, 0, 0], [0, 0, 0]]);
  assert.equal((await PATCH(req({ id: 'a2', taxable: true }))).status, 200, 'a changed choice keeps it too');
  ctx.mock.timers.setTime(Date.parse('2027-02-03T20:00:00Z'));
  trades.a1 = [trade('SELL', '2027-02-02T00:00:00Z', '-4', '200')]; trades.a2 = trades.a1; positions = [row('6', '25')]; // $150 left, so $50 was sold for $200
  assert.deepEqual(await seen(await POST(req({}))), [[0, 15_000, 0], [0, 15_000, 0]]);
});

test('tax lots added by hand are kept, used, and can be removed', async ctx => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-02-03T20:00:00Z') });
  const u = await user(), send = { id: 'a1', day: '2026-12-31' };
  trades = { a1: [trade('SELL', '2027-02-02T00:00:00Z', '-4', '200')], a2: [] }; positions = [{ instrument: abc, units: '6', cost_basis: '25' }];
  const first = async (r: Response) => { assert.equal(r.status, 200); const a = (await r.json()).brokers[0].accounts[0]; return [a.shortCents, a.longCents, a.unsure.length, a.lots]; };
  assert.deepEqual(await first(await POST(req(KEY))), [0, 0, 1, { positions: 1, known: 0, off: [], lists: [] }], 'linked after the year began');
  // 4 at $12.50 from 2024 and 6 at $25 from last fall. $150 is left, so the old ones were sold: $150 long.
  const rows = [['ABC', '2024-05-01', 4, 50], ['ABC', '2026-10-01', 6, 150]];
  const done = [0, 15_000, 0, { positions: 1, known: 1, off: [], lists: [{ day: '2026-12-31', count: 2 }] }];
  assert.deepEqual(await first(await PUT(req({ ...send, rows }))), done);
  assert.deepEqual(await first(await PUT(req({ ...send, rows }))), done, 'the same symbol again replaces it');
  assert.deepEqual((await first(await PUT(req({ ...send, rows: [['XYZ', '2024-05-01', 1, 1]] })))).slice(2), [0, { positions: 1, known: 1, off: ['XYZ'], lists: [{ day: '2026-12-31', count: 3 }] }]);
  const before = await stored(u);
  for (const bad of [{ id: 'nope' }, { day: '2027-02-04' }, { day: 'x' }, { rows: [['ABC', '2027-01-01', 1, 1]] }, { rows: [['ABC', '2024-05-01', 0, 1]] }, { rows: [['ABC', '2024-05-01', 1]] }, { rows: 'x' }]) assert.equal((await PUT(req({ ...send, rows, ...bad }))).status, 400, JSON.stringify(bad));
  assert.equal(await stored(u), before);
  assert.deepEqual((await first(await PUT(req({ ...send, rows: [] })))).slice(2), [1, { positions: 1, known: 0, off: [], lists: [] }]);
});

test('Plaid: a login is added, read page by page, and its sums follow the cost the broker reports', async () => {
  const u = await user(), send = { source: 'plaid' };
  assert.equal((await POST(req({ ...send, clientId: 'pc', consumerKey: 'wrong' }))).status, 502);
  assert.equal((await POST(req({ ...send, clientId: 'pc', consumerKey: 'made-up-plaid-secret' }))).status, 200);
  assert.deepEqual(await (await plaid.POST(req({}))).json(), { linkToken: 'link-1' });
  assert.deepEqual(plaidCalls.at(-1)![1].products, ['investments']);
  // Bought at $100 and $140, one sold at $120: a gain of $20 if the one left cost $140, a loss of $20 if it cost $100.
  moves = [move('sell', 'sell', '2027-02-01', -1, -120), move('buy', 'buy', '2027-01-04', 1, 100), move('buy', 'buy', '2027-01-05', 1, 140), move('cash', 'qualified dividend', '2027-01-06', 0, -3),
    move('buy', 'buy', '2026-03-01', 1, 10), move('sell', 'sell', '2026-04-01', -1, -15), move('cash', 'deposit', '2027-01-06', 0, -900, null), move('sell', 'sell', '2027-01-07', -50, -50, 's2'), ...Array.from({ length: 600 }, () => move('fee', 'management fee', '2026-05-05', 0, 1))];
  held = [{ account_id: 'p1', security_id: 's1', quantity: 1, cost_basis: 140, tax_lots: [] }];
  const r = await plaid.PUT(req({ publicToken: 'pub', name: 'Somewhere' })), body = await r.text();
  assert.equal(r.status, 200);
  const sums = (v: Row) => { const a = (v.brokers as { accounts: Row[] }[])[0].accounts; return a.map(x => [x.name, x.shortCents, x.longCents, x.dividendsCents, x.unsure]); };
  assert.deepEqual(sums(JSON.parse(body)), [['Somewhere Index 3333', 2_000, 0, 300, []]]);
  assert.deepEqual(JSON.parse(body).brokers[0].accounts[0].lastYear, { shortCents: 500, longCents: 0, sales: 1, unsure: 0, withCost: 1 });
  assert.ok(!/made-up-(access-token|plaid-secret)/.test(body), 'no key or token on the page');
  held[0].cost_basis = 100;
  assert.deepEqual(sums(await (await POST(req(send))).json()), [['Somewhere Index 3333', -2_000, 0, 300, []]]);

  await plaid.POST(req({ login: 'item-pub' }));
  assert.deepEqual([plaidCalls.at(-1)![1].access_token, plaidCalls.at(-1)![1].products], ['made-up-access-token', undefined], 'a repair does not use up a login');
  assert.equal((await plaid.POST(req({ login: 'nope' }))).status, 400);
  assert.equal((await DELETE(del('plaid'))).status, 200);
  assert.deepEqual([plaidCalls.at(-1)![0], (await taxView(u)).brokers], ['/item/remove', []]);
});

test('Plaid: a login survives a failed first read, and the message says what to do', async () => {
  const u = await user();
  await POST(req({ source: 'plaid', clientId: 'pc', consumerKey: 'made-up-plaid-secret' }));
  refuse = 'ITEM_LOGIN_REQUIRED';
  const r = await plaid.PUT(req({ publicToken: 'pub', name: 'Somewhere' }));
  assert.deepEqual([r.status, (await r.json()).error], [502, 'Somewhere needs you to sign in again. Choose "Sign in again" next to it.']);
  assert.deepEqual((await taxView(u)).brokers[0].logins, [{ id: 'item-pub', name: 'Somewhere' }]);
  refuse = null;
  assert.equal((await plaid.PUT(req({}))).status, 200);
  assert.equal((await POST(req({ source: 'x' }))).status, 400);
});

test('a brokerage\'s own connection: sign in there, come back, and every renewed token is saved before it is used', async () => {
  const u = await user(), post = (body: unknown, origin = 'https://app.example.com') => mcp.POST(new Request('http://internal.invalid/x', { method: 'POST', headers: { origin }, body: JSON.stringify(body) }) as never);
  const LOCAL = 'http://10.0.0.5:3000', plain = await post({ url: 'https://broker.example.com/mcp' }, LOCAL);
  assert.match((await plain.json()).error, /https address/);
  const back = (q: string) => mcp.GET(new Request(`http://internal.invalid/x?${q}`) as never);
  for (const url of ['http://broker.example.com/mcp', 'https://localhost/mcp', 'https://10.0.0.1/mcp', 'https://nas.local/mcp', 'x']) assert.equal((await post({ url })).status, 502, url);
  assert.equal((await post({})).status, 400, 'nothing to sign in to again');

  const go = new URL((await (await post({ url: 'https://broker.example.com/mcp' })).json()).go), q = go.searchParams;
  assert.deepEqual([go.origin + go.pathname, q.get('client_id'), q.get('redirect_uri'), q.get('resource'), q.get('code_challenge_method')], ['https://broker.example.com/authorize', 'made-up-app', 'https://app.example.com/api/budget/tax/brokers/mcp', 'https://broker.example.com/mcp', 'S256']);
  signIn.challenge = q.get('code_challenge')!;
  assert.equal((await back('state=other&code=good')).status, 400, 'someone else\'s sign-in');
  assert.deepEqual((await taxView(u)).brokers, [], 'not linked before it is done');
  const done = await back(`state=${q.get('state')}&code=good`);
  assert.deepEqual([done.status, done.headers.get('location')], [303, '/budget#taxes']);
  assert.equal((await back(`state=${q.get('state')}&code=good`)).status, 400, 'a code works once');

  // From the local http address: back through the https one learned above, then home, where the session is.
  const go2 = new URL((await (await post({}, LOCAL)).json()).go).searchParams, hop = (s: string) => mcpBack.GET(new Request(`http://internal.invalid/x?state=${s}&code=good&next=https://evil.example.com`) as never);
  assert.equal(go2.get('redirect_uri'), 'https://app.example.com/api/budget/tax/brokers/mcp/back');
  signIn.challenge = go2.get('code_challenge')!;
  assert.deepEqual([(await hop('other')).status, (await hop('')).status], [400, 400]);
  const home = new URL((await hop(go2.get('state')!)).headers.get('location')!);
  assert.equal(home.href, `${LOCAL}/api/budget/tax/brokers/mcp?state=${go2.get('state')}&code=good`);
  assert.equal((await back(home.search.slice(1))).status, 303);
  assert.equal((await hop(go2.get('state')!)).status, 400, 'nothing waits any more');

  // The made-up tokens last a minute, so each request below renews first. A lost refresh token would fail the second one.
  for (let n = 0; n < 2; n++) assert.deepEqual(await (await mcp.PUT()).json(), { offers: [{ name: 'lots', description: 'Open lots' }, { name: 'get_data_options', inputSchema: { properties: {} }, fields: { lot: ['made_up_cost'] } }, { name: 'one_schema', inputSchema: { properties: { account: {} } } }] }, 'only the tool that lists fields and takes no input is called');
  const text = JSON.stringify(await taxView(u)) + JSON.stringify(maskSettings(await prisma.setting.findMany({ where: { userId: u } })));
  assert.ok(!/made-up-(access|refresh)/.test(text), 'no token on the page');
  signIn.refresh = 'gone';
  assert.deepEqual([(await mcp.PUT()).status, (await (await mcp.PUT()).json()).error], [502, 'The brokerage needs you to sign in again.']);
  assert.equal((await DELETE(del('mcp'))).status, 200);
  assert.equal(signIn.lastForm?.get('client_id'), 'made-up-app');
  assert.deepEqual((await taxView(u)).brokers, []);
});

test('the daily read takes each link once a day, and one that fails does not stop the next', async ctx => {
  await prisma.setting.deleteMany({});
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-02-03T20:00:00Z') });
  const first = await user(); await POST(req(KEY));
  const second = await user(); await POST(req(KEY));
  calls = []; await syncAllBrokers();
  assert.equal(calls.length, 0, 'already read today');
  ctx.mock.timers.setTime(Date.parse('2027-02-04T20:00:00Z'));
  await upsertSetting(first, 'budget.snaptrade', JSON.stringify({ ...KEY, consumerKey: 'changed', asOf: '2027-02-03', accounts: [] }));
  ctx.mock.method(console, 'error', () => {});
  await syncAllBrokers();
  assert.deepEqual([(await taxView(first)).brokers[0].asOf, (await taxView(second)).brokers[0].asOf], ['2027-02-03', '2027-02-04']);
});

test('a brokerage that works out its own gains: its figures after wash sales are used, and a partial answer changes nothing', async () => {
  const u = await user(), from = (await (await mcp.POST(new Request('http://internal.invalid/x', { method: 'POST', headers: { origin: 'https://app.example.com' }, body: '{"url":"https://broker.example.com/mcp"}' }) as never)).json()).go, q = new URL(from).searchParams;
  signIn.challenge = q.get('code_challenge')!;
  await mcp.GET(new Request(`http://internal.invalid/x?state=${q.get('state')}&code=good`) as never);
  const lots = { shortTermGains: '100.10', shortTermAllowedLosses: '300.40', longTermGains: '50.00', longTermAllowedLosses: '0' };
  const paid = { qualifiedAmount: '10.00', nonQualifiedAmount: '2.00', paymentInLieuAmount: '0', moneyMarketAmount: '3.05', unclassifiedAmount: '1.00' };
  const two = [{ id: 'a', externalClearingAccountId: '1111', realizedLotsSummary: lots, dividendSummary: paid }, { id: 'b', externalClearingAccountId: '2222', realizedLotsSummary: null, dividendSummary: null }];
  const seen = async () => (await taxView(u)).brokers[0].accounts.map(a => [a.id, a.name, a.taxable, a.shortCents, a.longCents, a.dividendsCents]);
  const want = [['a', 'broker.example.com ...1111', true, -20030, 5000, 1605], ['b', 'broker.example.com ...2222', true, 0, 0, 0]];
  figures = { data: { user: { clearingAccounts: two } } };
  assert.equal((await POST(req({ source: 'mcp' }))).status, 200);
  assert.deepEqual(await seen(), want);
  assert.match(JSON.stringify(asked!.variables), /^\{"from":"\d{4}-01-01","to":"\d{4}-\d\d-\d\d"\}$/);

  for (const bad of [{ data: { user: { clearingAccounts: [two[1]] } }, errors: [{ message: 'made up' }] }, { data: { user: null } }, { user: { clearingAccounts: [{ ...two[0], realizedLotsSummary: { ...lots, shortTermGains: null } }] } }]) {
    figures = bad;
    assert.equal((await POST(req({ source: 'mcp' }))).status, 502);
    assert.deepEqual(await seen(), want, 'the last good figures stay');
  }
  assert.equal((await PATCH(req({ source: 'mcp', id: 'a', taxable: false }))).status, 200);
  figures = { user: { clearingAccounts: two } };
  assert.equal((await POST(req({ source: 'mcp' }))).status, 200, 'the token was renewed and saved each time, also when the read failed');
  assert.deepEqual((await seen()).map(a => a[2]), [false, true], 'a choice made by hand stays');
});
