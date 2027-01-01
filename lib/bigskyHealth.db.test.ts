// The BigSky health check against a real SQLite file, with BigSky's answers made up.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bigsky-health-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, getSetting, upsertSetting } = await import('./db.ts');
const { checkBigSkySessions } = await import('./bigskyHealth.ts');

const realFetch = globalThis.fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const asked: string[] = [];
/** BigSky: reads work; get-session gives `session`, with a new cookie when it was extended. */
function bigsky(session: { expiresAt: string } | null, setCookie?: string) {
  asked.length = 0;
  globalThis.fetch = (async (url: string | URL | Request) => {
    const u = String(url instanceof Request ? url.url : url);
    asked.push(u);
    if (u.includes('/api/auth/get-session')) return new Response(JSON.stringify(session && { session }), { headers: setCookie ? { 'set-cookie': setCookie } : {} });
    return new Response(JSON.stringify([{ result: { data: null } }]));
  }) as typeof fetch;
}
const value = async (key: string) => (await getSetting(null, key))?.value;
const warnings = () => prisma.apiError.count({ where: { context: { contains: 'BigSky session' } } });

test('a live session is extended, so nothing expires and nobody is told to sign in', async () => {
  await upsertSetting(null, 'bigsky_cookie', 'session_token=old; other=1');
  await upsertSetting(null, 'bigsky_session_expires', inDays(1));
  const until = inDays(10);
  bigsky({ expiresAt: until }, 'session_token=new; Max-Age=864000; Path=/');
  await checkBigSkySessions();
  assert.equal(await value('bigsky_session_expires'), until);
  assert.equal(await value('bigsky_cookie'), 'session_token=new; other=1');
  assert.equal(await warnings(), 0);
  assert.ok(!asked.some(u => u.includes('send-verification-otp')));
});

test('a cookie pasted after the old session ended counts as signed in', async () => {
  await upsertSetting(null, 'bigsky_cookie', 'session_token=pasted');
  await upsertSetting(null, 'bigsky_session_expires', inDays(-3));
  await upsertSetting(null, 'bigsky_needs_login', 'dead');
  const until = inDays(9);
  bigsky({ expiresAt: until });
  await checkBigSkySessions();
  assert.equal(await value('bigsky_needs_login'), '');
  assert.equal(await value('bigsky_session_expires'), until);
  assert.equal(await value('bigsky_cookie'), 'session_token=pasted');
  assert.equal(await warnings(), 0);
});

test('a session BigSky does not extend still warns', async () => {
  await upsertSetting(null, 'bigsky_session_expires', inDays(1));
  bigsky(null);
  await checkBigSkySessions();
  assert.equal(await warnings(), 1);
});
