// Budget alerts against a real SQLite file and a fake Pushover server: the plan step sends nothing and marks nothing told,
// only a successful send marks. All data is made up; nothing touches the network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-alerts-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

// Pushover: every call is answered ok unless `failSend`; the bodies of message posts are kept.
const sent: string[] = [];
let failSend = false;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const isMessage = req.url?.includes('messages.json');
    if (isMessage) sent.push(body);
    res.writeHead(isMessage && failSend ? 500 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(isMessage && failSend ? { errors: ['down'] } : { status: 1 }));
  });
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
process.env.PUSHOVER_API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const { prisma, upsertSetting, getSetting } = await import('../db.ts');
const { planBudgetAlertsRun, sendBudgetAlert, budgetOverCount } = await import('./alertsRun.ts');
const { setPrefs } = await import('./prefs.ts');
const prefsRoute = await import('../../app/api/budget/prefs/route.ts');

after(async () => { await prisma.$disconnect(); server.close(); rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date('2026-12-15T20:00:00Z'); // 12:00 in LA
let n = 0;
const user = async (budget = true) => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  if (budget) await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const as = (id: number | null) => { (globalThis as { __testCookies?: Record<string, string> }).__testCookies = id == null ? {} : { resell_uid: String(id) }; };
const told = async (u: number) => Object.keys(JSON.parse((await getSetting(u, 'budget.told'))?.value ?? '{}'));

// A budget user with a Groceries limit of 40000 and a Pushover account; priceRise and billShort are off so only the month is read.
async function setup() {
  const u = await user();
  await upsertSetting(u, 'pushover_user_key', 'test-user-key');
  await upsertSetting(u, 'pushover_app_token', 'test-app-token');
  await setPrefs(u, { alerts: { priceRise: false, billShort: false } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `p${n++}`, name: 'Test Account', kind: 'bank' } });
  const cat = await prisma.budgetCategory.create({ data: { userId: u, groupName: 'Test', name: 'Groceries', kind: 'spending' } });
  await prisma.budgetLimit.create({ data: { userId: u, categoryId: cat.id, limitCents: 40000 } });
  const spend = async (cents: number) => {
    const t = await prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: `t${n++}`, postedDate: '2026-12-10', amountCents: -cents, description: 'ACME MARKET', source: 'ofx' } });
    await prisma.budgetTxn.create({ data: { userId: u, txnId: t.id, categoryId: cat.id, source: 'user' } });
  };
  return { u, cat, spend };
}

test('first run seeds the told map and sends nothing; the check is recorded', async () => {
  const { u, cat, spend } = await setup();
  await spend(40001);
  const before = sent.length;
  assert.equal(await planBudgetAlertsRun(u, NOW), null);
  assert.deepEqual(await told(u), [`over:${cat.id}:2026-12`]);
  assert.equal((await getSetting(u, 'budget.alertsArmed'))?.value, 'true');
  assert.equal((await prisma.alertCheck.findFirstOrThrow({ where: { userId: u, name: 'budget' } })).lastError, null);
  assert.equal(await planBudgetAlertsRun(u, NOW), null); // already told
  assert.equal(sent.length, before);
});

test('plan makes no network call and marks nothing; only a successful send marks, a failed one marks nothing', async () => {
  const { u, cat, spend } = await setup();
  assert.equal(await planBudgetAlertsRun(u, NOW), null); // arms with nothing over
  await spend(40001);
  const before = sent.length;
  const m = await planBudgetAlertsRun(u, NOW);
  assert.equal(m?.text, '1 category is over its limit');
  assert.deepEqual(await planBudgetAlertsRun(u, NOW), m); // planning again changes nothing
  assert.equal(sent.length, before);
  assert.deepEqual(await told(u), []);

  failSend = true;
  await sendBudgetAlert(u, m!, NOW); // does not throw
  failSend = false;
  assert.deepEqual(await told(u), []);
  assert.equal(await getSetting(u, 'budget.alertSentOn'), null);

  await sendBudgetAlert(u, m!, NOW);
  assert.equal(sent.length, before + 2);
  const body = new URLSearchParams(sent[sent.length - 1]);
  assert.equal(body.get('message'), '1 category is over its limit');
  assert.equal(body.get('title'), 'Budget');
  assert.ok(!/Groceries|\$/.test(sent[sent.length - 1]));
  assert.deepEqual(await told(u), [`over:${cat.id}:2026-12`]);
  assert.equal((await getSetting(u, 'budget.alertSentOn'))?.value, '2026-12-15');
  assert.equal(await planBudgetAlertsRun(u, NOW), null);
  assert.equal(await budgetOverCount(u, NOW), 1);
  const off = await user(false);
  assert.equal(await budgetOverCount(off, NOW), undefined);
  assert.equal(await prisma.budgetCategory.count({ where: { userId: off } }), 0);
});

test('without Pushover keys a send marks nothing and does not throw', async () => {
  const { u, spend } = await setup();
  await prisma.setting.deleteMany({ where: { userId: u, key: { startsWith: 'pushover_' } } });
  await planBudgetAlertsRun(u, NOW);
  await spend(40001);
  const m = await planBudgetAlertsRun(u, NOW);
  await sendBudgetAlert(u, m!, NOW);
  assert.deepEqual(await told(u), []);
});

test('prefs route: defaults, partial update, bad values 400, 401 signed out, 404 without budget, never another user', async () => {
  const a = await user(), b = await user(), none = await user(false);
  const put = (body: unknown) => prefsRoute.PUT(new Request('http://localhost/api/budget/prefs', { method: 'PUT', body: JSON.stringify(body) }) as never);
  as(null);
  assert.equal((await prefsRoute.GET()).status, 401);
  as(none);
  assert.equal((await prefsRoute.GET()).status, 404);
  as(a);
  const cur = await (await prefsRoute.GET()).json();
  assert.deepEqual(cur.alerts, { over: true, near: false, unusual: false, priceRise: true, billShort: true });
  const r = await put({ alerts: { near: true }, autoSort: false });
  assert.equal(r.status, 200);
  const next = await r.json();
  assert.deepEqual([next.alerts.near, next.alerts.over, next.autoSort], [true, true, false]);
  assert.equal((await put({ alerts: { near: 'yes' } })).status, 400);
  assert.equal((await put({ alerts: { bogus: true } })).status, 400);
  assert.equal((await put({ alerts: 'on' })).status, 400);
  assert.equal((await put({ forecastCards: 1 })).status, 400);
  assert.deepEqual((await put({ skipAccounts: [1] }).then(x => x.json())).skipAccounts, []); // not settable here
  as(b);
  assert.equal((await (await prefsRoute.GET()).json()).alerts.near, false);
  as(null);
});
