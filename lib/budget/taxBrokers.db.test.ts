// The brokerage link against a real SQLite file and a made-up SnapTrade: signing, paging, storage, and what reaches the page.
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
const { EMPTY_TAX } = await import('./tax.ts');
const { maskSettings } = await import('../settingsMask.ts');
const { POST, PATCH, DELETE } = await import('../../app/api/budget/tax/brokers/route.ts');
const realFetch = globalThis.fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const KEY = { clientId: 'made-up-client', consumerKey: 'made-up-secret' };
const abc = { kind: 'stock', id: '1', symbol: 'ABC' };
const trade = (type: string, date: string, units: string, amount: string) => ({ type, date, units, amount, instrument: abc, priced_in: { kind: 'cash', code: 'USD' } });
type Row = Record<string, unknown>;
let accounts: Row[], trades: Record<string, Row[]>, pageSize: number, fail: number | null, calls: string[];
beforeEach(() => {
  accounts = [{ kind: 'investment', id: 'a1', display_name: 'Individual', masked_account_number: '****1111', raw_type: 'Margin' }, { kind: 'investment', id: 'a2', display_name: 'Mine', masked_account_number: '****2222', raw_type: 'TRADITIONAL_IRA' },
    { kind: 'deposit', id: 'a3', display_name: 'Checking' }, { kind: 'investment', id: 'a4', is_paper: true }];
  const both = [trade('SELL', '2027-02-02T00:00:00Z', '-1', '150'), trade('BUY', '2027-01-06T01:30:00Z', '1', '-100')];
  trades = { a1: both, a2: both }; pageSize = 1000; fail = null; calls = [];
});
globalThis.fetch = (async (input: unknown, init?: { headers?: Record<string, string>; method?: string }) => {
  const u = new URL(String(input)), q = u.search.slice(1);
  calls.push(u.pathname);
  assert.equal(u.origin, 'https://api.snaptrade.com');
  assert.equal(init?.method ?? 'GET', 'GET', 'nothing but reads');
  if (fail) return new Response('{}', { status: fail });
  const want = crypto.createHmac('sha256', KEY.consumerKey).update(`{"content":null,"path":"${u.pathname}","query":"${q}"}`).digest('base64');
  if (u.searchParams.get('clientId') !== KEY.clientId || init?.headers?.Signature !== want) return new Response('{}', { status: 401 });
  if (u.pathname === '/accounts/all') return Response.json({ results: accounts });
  const [, , id, what] = u.pathname.split('/');
  if (what === 'positions') return Response.json({ results: [] });
  const from = Number(u.searchParams.get('offset'));
  return Response.json({ data: trades[id].slice(from, from + pageSize), pagination: { offset: from, limit: pageSize, total: trades[id].length } });
}) as typeof fetch;

let n = 0;
const user = async () => { const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id; await upsertSetting(id, 'budget.enabled', 'true'); (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(id) }; return id; };
const req = (body: unknown) => new Request('http://internal.invalid/api/budget/tax/brokers', { method: 'POST', body: JSON.stringify(body) }) as never;
const stored = async (u: number) => (await prisma.setting.findFirst({ where: { userId: u, key: 'budget.snaptrade' } }))?.value;

test('linking reads every page, counts taxable accounts only, and never shows the key', async () => {
  const u = await user();
  pageSize = 1;
  const r = await POST(req(KEY)), body = await r.text(), view = JSON.parse(body);
  assert.equal(r.status, 200);
  assert.deepEqual(view.brokers.accounts.map((a: Row) => [a.name, a.taxable, a.shortCents, a.unsure]), [['Individual 1111', true, 5_000, []], ['Mine 2222', false, 5_000, []]]);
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
  assert.equal((await DELETE()).status, 200);
  assert.deepEqual([await stored(u), (await taxView(u)).brokers], [undefined, null]);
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
