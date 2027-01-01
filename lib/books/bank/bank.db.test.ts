// DB-level tests for the bank feed against a real SQLite file (migrations applied to a temp DB).
// Run with `npm run test:books-db`. Uses an injected fake fetch; nothing touches the network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bank-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
const KEY = 'ab'.repeat(32); // made-up 64-hex key
process.env.EXTENSION_DATA_KEY = KEY;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../../db.ts');
const svc = await import('./service.ts');
const { loadOrderBankHistory } = await import('./orderHistory.ts');
const { runWithBooks } = await import('../api.ts');
const { addDays, laDay } = await import('../dates.ts');
const { upsertSetting } = await import('../../db.ts');

type Resp = { status: number; ok: boolean; text(): Promise<string> };
const resp = (status: number, body: string): Resp => ({ status, ok: status >= 200 && status < 300, text: async () => body });
const E = (d: string) => Math.floor(Date.parse(`${d}T12:00:00Z`) / 1000);
const TOKEN = Buffer.from('https://bridge.simplefin.org/simplefin/claim/FAKE').toString('base64');
const ACCESS = 'https://fake-user:fake-pass@bridge.simplefin.org/simplefin';

let u1 = 0, u2 = 0;
let claims = 0;
let accountsBody: unknown = {};
const fakeFetch = async (url: string, init?: { method?: string }) => {
  if (init?.method === 'POST') { claims++; return resp(200, ACCESS); }
  return resp(200, JSON.stringify(accountsBody));
};
const acctBody = (txns: unknown[]) => ({
  errlist: [{ code: 'con.auth', msg: 'Sign in again at the fake bank', conn_id: 'C1' }],
  connections: [{ conn_id: 'C1', name: 'Fake Bank', org_id: 'fake.example' }],
  accounts: [{ id: 'A1', name: 'Everyday Checking', conn_id: 'C1', currency: 'USD', balance: '100.00', 'balance-date': E('2026-11-10'), transactions: txns }],
});

before(async () => {
  u1 = (await prisma.user.create({ data: { name: 'one' } })).id;
  u2 = (await prisma.user.create({ data: { name: 'two' } })).id;
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('connect refuses without the encryption key and does not claim the token', async () => {
  delete process.env.EXTENSION_DATA_KEY;
  try {
    await assert.rejects(svc.connectSimpleFin(u1, TOKEN, { fetch: fakeFetch }), /EXTENSION_DATA_KEY/);
    assert.equal(claims, 0); // the single-use token was not spent
    assert.equal(await prisma.bankConnection.count({ where: { userId: u1 } }), 0);
  } finally { process.env.EXTENSION_DATA_KEY = KEY; }
});

test('connect stores the Access URL encrypted, never in the clear', async () => {
  await svc.connectSimpleFin(u1, TOKEN, { fetch: fakeFetch });
  assert.equal(claims, 1);
  const c = await prisma.bankConnection.findFirstOrThrow({ where: { userId: u1 } });
  assert.match(c.accessUrlEnc, /^v1:/);
  assert.ok(!c.accessUrlEnc.includes('fake-pass'));
  const st = await svc.connectionStatus(u1);
  assert.ok(!JSON.stringify(st).includes('fake-pass'));
});

test('flag off: runWithBooks answers 404; flag on: runs the body', async () => {
  let ran = 0;
  const r1 = await runWithBooks(u1, async () => { ran++; return Response.json({ ok: true }); });
  assert.equal(r1.status, 404);
  assert.equal(ran, 0);
  await upsertSetting(u1, 'accounting.enabled', 'true');
  const r2 = await runWithBooks(u1, async () => { ran++; return Response.json({ ok: true }); });
  assert.equal(r2.status, 200);
  assert.equal(ran, 1);
});

test('sync inserts, a re-sync adds nothing, and a pending row that posts is updated in place (no duplicate)', async () => {
  const now = new Date('2026-11-12T20:00:00Z');
  accountsBody = acctBody([
    { id: 'T1', posted: E('2026-11-09'), amount: '-42.10', description: 'COFFEE SHOP' },
    { id: 'T2', posted: 0, amount: '-9.99', description: 'STREAMING', pending: true, transacted_at: E('2026-11-10') },
  ]);
  const s1 = await svc.syncSimpleFin(u1, { fetch: fakeFetch, now });
  assert.deepEqual([s1.inserted, s1.updated, s1.accounts], [2, 0, 1]);
  assert.equal(s1.errors[0].code, 'con.auth'); // surfaced, not swallowed
  assert.match((await svc.connectionStatus(u1)).connection!.errors[0].msg, /Sign in again/);
  const s2 = await svc.syncSimpleFin(u1, { fetch: fakeFetch, now: new Date(now.getTime() + 3600_000) });
  assert.deepEqual([s2.inserted, s2.updated, s2.removed], [0, 0, 0]);
  // the pending charge posts
  accountsBody = acctBody([
    { id: 'T1', posted: E('2026-11-09'), amount: '-42.10', description: 'COFFEE SHOP' },
    { id: 'T2', posted: E('2026-11-11'), amount: '-9.99', description: 'STREAMING' },
  ]);
  const s3 = await svc.syncSimpleFin(u1, { fetch: fakeFetch, now: new Date(now.getTime() + 2 * 3600_000) });
  assert.deepEqual([s3.inserted, s3.updated], [0, 1]);
  const rows = await prisma.bankTransaction.findMany({ where: { userId: u1 }, orderBy: { id: 'asc' } });
  assert.equal(rows.length, 2);
  assert.equal(rows[1].pending, false);
  assert.equal(rows[1].postedDate, '2026-11-11');
  const bal = await prisma.bankAccount.findFirstOrThrow({ where: { userId: u1 } });
  assert.equal(bal.balanceCents, 10000);
});

test('after a sync that records a sign-in error: no credential reaches the status, the link is the bridge origin, first-seen survives later syncs', async () => {
  const st = await svc.connectionStatus(u1);
  const json = JSON.stringify(st);
  for (const bad of ['fake-pass', 'fake-user', '/simplefin']) assert.ok(!json.includes(bad), `status leaked ${bad}`);
  const e = st.connection!.errors[0];
  assert.equal(e.code, 'con.auth');
  assert.equal(e.help.link?.url, 'https://bridge.simplefin.org');
  // three syncs recorded the same error; the first one's time is kept
  assert.equal(e.firstSeenAt, '2026-11-12T20:00:00.000Z');
  assert.equal(e.help.since, '2026-11-12');
  const raw = (await prisma.bankConnection.findFirstOrThrow({ where: { userId: u1 } })).lastErrors ?? '';
  assert.ok(!raw.includes('fake-pass') && !raw.includes('fake-user'));
});

test('a null or non-object entry in the stored error list is skipped; the sync still completes and keeps valid entries', async () => {
  const c = await prisma.bankConnection.findFirstOrThrow({ where: { userId: u1 } });
  const kept = '2026-11-01T00:00:00.000Z';
  await prisma.bankConnection.update({ where: { id: c.id }, data: { lastSyncAt: null, lastErrors: JSON.stringify([null, 5, 'x', { msg: 'no code' }, { code: 'con.auth', msg: 'old', connId: 'C1', firstSeenAt: kept }]) } });
  const before = await svc.connectionStatus(u1); // must not throw either
  assert.equal(before.connection!.errors.length, 1);
  const now = new Date('2026-11-13T20:00:00Z');
  await svc.syncSimpleFin(u1, { fetch: fakeFetch, now });
  const after = await svc.connectionStatus(u1);
  assert.equal(after.connection!.errors[0].firstSeenAt, kept);
  assert.ok((await prisma.bankConnection.findFirstOrThrow({ where: { userId: u1 } })).lastSyncAt);
});

const errBody = (errlist: unknown[]) => ({
  errlist,
  connections: [{ conn_id: 'C1', name: 'Fake Bank', org_id: 'fake.example' }],
  accounts: [{ id: 'A1', name: 'Everyday Checking', conn_id: 'C1', currency: 'USD', balance: '100.00', 'balance-date': E('2026-11-10'), transactions: [] }],
});
const HISTORY_KEY = 'bank.simplefin.errorHistory';
let uH = 0;

test('connectionStatus help for an act.* and a con.* error: meaning, action, link, LA-day since; the history is written', async () => {
  uH = (await prisma.user.create({ data: { name: 'three' } })).id;
  await svc.connectSimpleFin(uH, TOKEN, { fetch: fakeFetch });
  accountsBody = errBody([
    { code: 'act.missingdata', msg: 'Failed to get complete transaction set', conn_id: 'C1', account_id: 'A1' },
    { code: 'con.auth', msg: 'Sign in again', conn_id: 'C1' },
  ]);
  await svc.syncSimpleFin(uH, { fetch: fakeFetch, now: new Date('2026-11-12T02:00:00Z') });
  const errs = (await svc.connectionStatus(uH)).connection!.errors;
  const act = errs.find(e => e.code === 'act.missingdata')!;
  assert.match(act.help.who, /Everyday Checking/);
  assert.match(act.help.meaning, /incomplete list/);
  assert.match(act.help.action, /Still failing after \d+ days/); // first seen long before the real clock
  assert.equal(act.help.since, '2026-11-11'); // 02:00 UTC is the evening before in Los Angeles
  const con = errs.find(e => e.code === 'con.auth')!;
  assert.match(con.help.meaning, /Fake Bank needs you to sign in again/);
  assert.equal(con.help.action, 'Sign in again for Fake Bank at SimpleFIN Bridge.');
  assert.equal(con.help.link?.url, 'https://bridge.simplefin.org');
  const hist = JSON.parse((await prisma.setting.findFirstOrThrow({ where: { userId: uH, key: HISTORY_KEY } })).value);
  assert.deepEqual(hist.map((h: { code: string }) => h.code).sort(), ['act.missingdata', 'con.auth']);
  assert.ok(hist.every((h: { clearedAt: unknown; firstSeenAt: string }) => h.clearedAt === null && h.firstSeenAt === '2026-11-12T02:00:00.000Z'));
});

test('recent problems: newest first, old cleared ones dropped from the history after a sync, dates are LA days', async () => {
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const ent = (code: string, from: number, cleared: number) => ({ code, accountId: null, connId: 'C1', connName: 'Fake Bank', firstSeenAt: day(from), lastSeenAt: day(cleared), clearedAt: day(cleared) });
  await upsertSetting(uH, HISTORY_KEY, JSON.stringify([ent('con.old', 50, 40), ent('con.b', 9, 5), ent('con.d', 3, 1), ent('con.c', 6, 3)]));
  const order = (await svc.connectionStatus(uH)).connection!.recent.map(r => r.code);
  assert.deepEqual(order, ['con.d', 'con.c', 'con.b']);
  accountsBody = errBody([]);
  await svc.syncSimpleFin(uH, { fetch: fakeFetch, now: new Date() });
  const hist = JSON.parse((await prisma.setting.findFirstOrThrow({ where: { userId: uH, key: HISTORY_KEY } })).value);
  assert.deepEqual(hist.map((h: { code: string }) => h.code).sort(), ['con.b', 'con.c', 'con.d']);
  assert.ok(!hist.some((h: { code: string }) => h.code === 'con.old'));
});

test('a failing problem-history write does not stop the sync', async () => {
  await prisma.$executeRawUnsafe(`CREATE TRIGGER no_hist_ins BEFORE INSERT ON "Setting" WHEN NEW.key = '${HISTORY_KEY}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  await prisma.$executeRawUnsafe(`CREATE TRIGGER no_hist_upd BEFORE UPDATE ON "Setting" WHEN NEW.key = '${HISTORY_KEY}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  try {
    accountsBody = errBody([]);
    const when = new Date(Date.now() + 3600_000);
    await svc.syncSimpleFin(uH, { fetch: fakeFetch, now: when });
    assert.equal((await prisma.bankConnection.findFirstOrThrow({ where: { userId: uH } })).lastSyncAt?.getTime(), when.getTime());
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER no_hist_ins');
    await prisma.$executeRawUnsafe('DROP TRIGGER no_hist_upd');
  }
});

test('sync respects the manual gap and the encrypted URL is decrypted only in memory', async () => {
  const c = await prisma.bankConnection.findFirstOrThrow({ where: { userId: u1 } });
  await prisma.bankConnection.update({ where: { id: c.id }, data: { lastSyncAt: new Date() } });
  await assert.rejects(svc.syncSimpleFin(u1, { fetch: fakeFetch, manual: true }), /a moment ago/);
});

const OFX = `OFXHEADER:100
DATA:OFXSGML
VERSION:102

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD
<BANKACCTFROM><BANKID>1<ACCTID>99990001234<ACCTTYPE>CHECKING</BANKACCTFROM>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261103<TRNAMT>-25.50<FITID>F1<NAME>GROCERY</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261104<TRNAMT>-5.00<NAME>VENDING</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261104<TRNAMT>-5.00<NAME>VENDING</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

test('OFX upload inserts once; re-upload inserts nothing', async () => {
  const bytes = new TextEncoder().encode(OFX);
  const a = await svc.importOfx(u2, bytes);
  assert.equal(a.inserted, 3);
  const b = await svc.importOfx(u2, bytes);
  assert.deepEqual([b.inserted, b.updated], [0, 0]);
  assert.equal(await prisma.bankTransaction.count({ where: { userId: u2 } }), 3);
  const acct = await prisma.bankAccount.findFirstOrThrow({ where: { userId: u2 } });
  assert.equal(acct.last4, '1234');
  await assert.rejects(svc.importOfx(u2, new Uint8Array(26 * 1024 * 1024)), /larger than/);
  await assert.rejects(svc.importOfx(u2, new TextEncoder().encode('hello')), /OFX/);
});

test('transfer suggestion across two accounts; accept pairs both, ignore and reset work; other users cannot touch rows', async () => {
  const a = await prisma.bankAccount.create({ data: { userId: u2, provider: 'ofx', providerAccountId: 'ofx:aaaa', name: 'Checking' } });
  const b = await prisma.bankAccount.create({ data: { userId: u2, provider: 'ofx', providerAccountId: 'ofx:bbbb', name: 'Savings' } });
  const mk = (accId: number, id: string, amt: number) => prisma.bankTransaction.create({ data: { userId: u2, bankAccountId: accId, providerTxnId: id, source: 'ofx', postedDate: '2026-11-05', amountCents: amt, description: 'XFER' } });
  const t1 = await mk(a.id, 'x1', -77700);
  const t2 = await mk(b.id, 'x2', 77700);
  await svc.runMatching(u2);
  const s1 = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t1.id } });
  assert.equal(s1.matchStatus, 'suggested');
  await assert.rejects(svc.applyMatchAction(u1, t1.id, { action: 'accept' }), /not found/);
  await svc.applyMatchAction(u2, t1.id, { action: 'accept' });
  const [m1, m2] = await Promise.all([t1.id, t2.id].map(id => prisma.bankTransaction.findUniqueOrThrow({ where: { id } })));
  assert.deepEqual([m1.matchStatus, m2.matchStatus], ['matched', 'matched']);
  assert.deepEqual([m1.matchedTxnId, m2.matchedTxnId], [null, null]); // the old columns are no longer written
  const l1 = await prisma.bankMatch.findMany({ where: { txnId: { in: [t1.id, t2.id] } }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(l1.map(l => [l.txnId, l.kind, l.refId, l.amountCents]), [[t1.id, 'transfer', t2.id, 77700], [t2.id, 'transfer', t1.id, 77700]]);
  await svc.applyMatchAction(u2, t1.id, { action: 'reset' });
  assert.equal(await prisma.bankMatch.count({ where: { txnId: { in: [t1.id, t2.id] } } }), 0);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t2.id } })).matchStatus, 'suggested'); // undone, and offered again
  await svc.applyMatchAction(u2, t2.id, { action: 'ignore' });
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t2.id } })).matchStatus, 'ignored');
  // an ignored row is not re-suggested
  await svc.runMatching(u2);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t2.id } })).matchStatus, 'ignored');
});

test('card charge suggests the order; accepting writes a link and, with bank posting off, no journal rows', async () => {
  const card = await prisma.creditCard.create({ data: { userId: u2, name: 'Test card', last4: '4242' } });
  const ord = await prisma.order.create({ data: { userId: u2, platform: 'Amazon', orderNumber: '111-0000000-0000001', orderDate: new Date('2026-11-05T20:00:00Z'), cost: 50, cardId: card.id } });
  const acct = await prisma.bankAccount.create({ data: { userId: u2, provider: 'ofx', providerAccountId: 'ofx:cccc', name: 'Test card', kind: 'credit', last4: '4242' } });
  const t = await prisma.bankTransaction.create({ data: { userId: u2, bankAccountId: acct.id, providerTxnId: 'c1', source: 'ofx', postedDate: '2026-11-06', amountCents: -5000, description: 'AMZN Mktp US' } });
  const journalBefore = await prisma.journalEntry.count({ where: { userId: u2 } });
  await svc.runMatching(u2);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t.id } })).matchStatus, 'suggested');
  await svc.applyMatchAction(u2, t.id, { action: 'accept' });
  const m = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t.id } });
  assert.equal(m.matchStatus, 'matched');
  assert.equal(m.matchedOrderId, null);
  const link = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: t.id } });
  assert.deepEqual([link.kind, link.refId, link.amountCents], ['order_charge', ord.id, 5000]);
  assert.equal(await prisma.journalEntry.count({ where: { userId: u2 } }), journalBefore);
});

// ---- P3: links, posting, reconcile, lock gate ----
let u3 = 0;
const DAY = '2027-02-10';
async function setup3() {
  u3 = (await prisma.user.create({ data: { name: 'three' } })).id;
  await upsertSetting(u3, 'accounting.enabled', 'true');
  await upsertSetting(u3, 'accounting.goLive', '2027-01-01');
  const la = await prisma.ledgerAccount.create({ data: { userId: u3, code: '1010', name: 'Checking', type: 'asset', business: 'shared' } });
  const mapped = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:m3', name: 'Mapped checking', ledgerAccountId: la.id } });
  const unmapped = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:p3', name: 'Personal account' } });
  const row = (bankAccountId: number, id: string, amountCents: number, postedDate = DAY) =>
    prisma.bankTransaction.create({ data: { userId: u3, bankAccountId, providerTxnId: id, source: 'ofx', postedDate, amountCents, description: `made up ${id}` } });
  return { la, mapped, unmapped, row };
}
const liveBank = (userId: number) => prisma.journalEntry.findMany({ where: { userId, sourceKey: { startsWith: 'bank:' }, reversedAt: null, source: 'bank' }, include: { lines: true } });

test('migration SQL copies today refs into links (order, transfer, ignored) and leaves the old columns', async () => {
  const uu = (await prisma.user.create({ data: { name: 'legacy' } })).id;
  const acc = await prisma.bankAccount.create({ data: { userId: uu, provider: 'ofx', providerAccountId: 'ofx:legacy', name: 'Old' } });
  const mk = (id: string, amt: number, extra: Record<string, unknown>) =>
    prisma.bankTransaction.create({ data: { userId: uu, bankAccountId: acc.id, providerTxnId: id, source: 'ofx', postedDate: '2026-11-01', amountCents: amt, description: id, ...extra } });
  const a = await mk('l1', -2500, { matchStatus: 'matched', matchedOrderId: 42 });
  const b = await mk('l2', -900, { matchStatus: 'matched', matchedTxnId: 4321 });
  const c = await mk('l3', -100, { matchStatus: 'ignored' });
  await mk('l4', -100, { matchStatus: 'unmatched' });
  const { readFileSync } = await import('node:fs');
  const sql = readFileSync(path.join(process.cwd(), 'prisma/migrations/20261117000000_bank_match_statement_balance/migration.sql'), 'utf8');
  const copy = sql.slice(sql.indexOf('-- Copy today')).split(';').map(x => x.replace(/^--.*$/gm, '').trim()).filter(Boolean);
  assert.equal(copy.length, 3);
  const before = await prisma.bankMatch.count({ where: { userId: uu } });
  for (const stmt of copy) await prisma.$executeRawUnsafe(`${stmt} AND "userId" = ${uu}`); // scoped: other tests' rows already have links
  assert.equal(before, 0);
  const links = await prisma.bankMatch.findMany({ where: { userId: uu }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(links.map(l => [l.txnId, l.kind, l.refId, l.amountCents]), [[a.id, 'order_charge', 42, 2500], [b.id, 'transfer', 4321, 900], [c.id, 'ignore', 0, 100]]);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: a.id } })).matchedOrderId, 42);
});

test('link sums are enforced: a row cannot be linked for more or less than its amount', async () => {
  const { mapped, row } = await setup3();
  const t = await row(mapped.id, 'sum1', -5000);
  await assert.rejects(svc.writeLinks(t.id, u3, [{ txnId: t.id, kind: 'order_charge', refId: 1, amountCents: 4000 }], 'matched'), /add up/);
  await assert.rejects(svc.writeLinks(t.id, u3, [{ txnId: t.id, kind: 'order_charge', refId: 1, amountCents: 3000 }, { txnId: t.id, kind: 'cost', refId: 2, amountCents: 3000 }], 'matched'), /add up/);
  await assert.rejects(svc.writeLinks(t.id, u3, [{ txnId: t.id, kind: 'order_charge', refId: 1, amountCents: 3000 }, { txnId: t.id, kind: 'order_charge', refId: 2, amountCents: 2000 }], 'matched'), /one order/);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 0);
  await svc.writeLinks(t.id, u3, [{ txnId: t.id, kind: 'order_charge', refId: 1, amountCents: 3000 }, { txnId: t.id, kind: 'cost', refId: 2, amountCents: 2000 }], 'matched');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 2);
  await assert.rejects(prisma.bankMatch.create({ data: { userId: u3, txnId: t.id, kind: 'order_charge', refId: 1, amountCents: 1 } }), /Unique/i); // one link per (row, kind, ref)
});

test('link by hand: by order number or #id; an order takes charges until paid, then refuses; undoing one charge keeps the others', async () => {
  const { mapped, row } = await setup3();
  const o = await prisma.order.create({ data: { userId: u3, platform: 'Acme', orderNumber: 'MADEUP-100', orderDate: new Date('2027-02-05T20:00:00Z'), cost: 100, subtotalAmount: 100, taxAmount: 0 } });
  const a = await row(mapped.id, 'lh1', -4000);
  const b = await row(mapped.id, 'lh2', -6000);
  const c = await row(mapped.id, 'lh3', -500);
  await assert.rejects(svc.applyMatchAction(u3, a.id, { action: 'link', orderNumber: 'NOPE-1' }), /no order has/);
  await svc.applyMatchAction(u3, a.id, { action: 'link', orderNumber: ' MADEUP-100 ' });
  await svc.applyMatchAction(u3, b.id, { action: 'link', orderId: o.id });
  await assert.rejects(svc.applyMatchAction(u3, c.id, { action: 'link', orderId: o.id }), /paid in full/);
  await assert.rejects(svc.applyMatchAction(u3, a.id, { action: 'link', orderId: o.id }), /already linked/);
  const links = await prisma.bankMatch.findMany({ where: { userId: u3, kind: 'order_charge', refId: o.id }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(links.map(l => [l.txnId, l.amountCents]), [[a.id, 4000], [b.id, 6000]]);
  await svc.applyMatchAction(u3, a.id, { action: 'reset' });
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: a.id } })).matchStatus, 'unmatched');
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: b.id } })).matchStatus, 'matched');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: b.id, kind: 'order_charge' } }), 1);
  await svc.applyMatchAction(u3, c.id, { action: 'link', orderId: o.id }); // part paid again: room for it
});

test('a credit linked to an order with no return is the sale payment: a direct sale is marked paid and linked; a bare number is the order id', async () => {
  const { mapped, row } = await setup3();
  const mk = (n: string, extra: Record<string, unknown> = {}) => prisma.order.create({ data: { userId: u3, platform: 'Made Up Mint', orderNumber: n, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 50, salePrice: 57, ...extra } });
  const o = await mk('MADEUP-300');
  const t = await row(mapped.id, 'ds1', 5700);
  await svc.applyMatchAction(u3, t.id, { action: 'link', orderNumber: String(o.id) }); // typed without the #
  const links = await prisma.bankMatch.findMany({ where: { txnId: t.id } });
  assert.deepEqual(links.map(l => [l.kind, l.refId, l.amountCents]), [['payout', o.id, 5700]]);
  const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(after.bgPaidAmount, 57);
  assert.equal(after.bgPaidAt?.toISOString().slice(0, 10), DAY);
  const again = await row(mapped.id, 'ds2', 100);
  await assert.rejects(svc.applyMatchAction(u3, again.id, { action: 'link', orderId: o.id }), /already linked to a deposit/);
  // too big for the sale: refused, and the order is put back unpaid
  const big = await mk('MADEUP-301');
  const tb = await row(mapped.id, 'ds3', 9000);
  await assert.rejects(svc.applyMatchAction(u3, tb.id, { action: 'link', orderId: big.id }), /owed less/);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: big.id } })).bgPaidAmount, null);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: tb.id } }), 0);
  // a group's order, an order with no sale price, a gift card order: refused, nothing written
  for (const [ord, re] of [[await mk('MADEUP-302', { bfmrStatus: 'received' }), /group marks it paid/], [await mk('MADEUP-303', { salePrice: null }), /no sale price/], [await mk('MADEUP-304', { platform: 'Made Up Gift Card Shop' }), /gift card/]] as const) {
    await assert.rejects(svc.applyMatchAction(u3, tb.id, { action: 'link', orderId: ord.id }), re);
    assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: ord.id } })).bgPaidAmount, null);
  }
  // an order with a return still takes the credit as its refund
  const withRet = await mk('MADEUP-305');
  await prisma.orderReturn.create({ data: { orderId: withRet.id, itemName: 'made up item', status: 'refunded', refundAmount: 90, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  await svc.applyMatchAction(u3, tb.id, { action: 'link', orderId: withRet.id });
  assert.equal((await prisma.bankMatch.findFirstOrThrow({ where: { txnId: tb.id } })).kind, 'order_refund');
});

test('a card charge is refused for an order on another card', async () => {
  const { row } = await setup3();
  const c1 = await prisma.creditCard.create({ data: { userId: u3, name: 'Card one', last4: '1111' } });
  const c2 = await prisma.creditCard.create({ data: { userId: u3, name: 'Card two', last4: '2222' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:c1', name: 'Card one', kind: 'credit', creditCardId: c1.id } });
  const o = await prisma.order.create({ data: { userId: u3, platform: 'Acme', orderDate: new Date('2027-02-05T20:00:00Z'), cost: 20, cardId: c2.id } });
  const t = await row(acct.id, 'oc1', -2000);
  await assert.rejects(svc.applyMatchAction(u3, t.id, { action: 'link', orderId: o.id }), /different card/);
});

test('the card guard compares last4: another record of the same physical card links, a different last4 is refused', async () => {
  const { row } = await setup3();
  const a = await prisma.creditCard.create({ data: { userId: u3, name: 'Rec A', last4: '4444' } });
  const b = await prisma.creditCard.create({ data: { userId: u3, name: 'Rec B', last4: '4444' } });
  const other = await prisma.creditCard.create({ data: { userId: u3, name: 'Rec C', last4: '5555' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:g1', name: 'Rec A acct', kind: 'credit', last4: '4444', creditCardId: a.id } });
  const mkOrder = (cardId: number) => prisma.order.create({ data: { userId: u3, platform: 'Acme', orderDate: new Date('2027-02-05T20:00:00Z'), cost: 20, cardId } });
  const ob = await mkOrder(b.id), oc = await mkOrder(other.id);
  const t = await row(acct.id, 'g1', -2000);
  await assert.rejects(svc.applyMatchAction(u3, t.id, { action: 'link', orderId: oc.id }), /different card/);
  await svc.applyMatchAction(u3, t.id, { action: 'link', orderId: ob.id });
  assert.equal((await prisma.bankMatch.findFirstOrThrow({ where: { txnId: t.id } })).refId, ob.id);
});

test('a refund can arrive in parts: two credits fill a return, a third is refused', async () => {
  const { mapped, row } = await setup3();
  const o = await prisma.order.create({ data: { userId: u3, platform: 'Acme', orderNumber: 'MADEUP-200', orderDate: new Date('2027-02-01T20:00:00Z'), cost: 45 } });
  const r = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 45, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  const a = await row(mapped.id, 'pr1', 2000);
  const b = await row(mapped.id, 'pr2', 2500);
  const c = await row(mapped.id, 'pr3', 100);
  await svc.applyMatchAction(u3, a.id, { action: 'link', orderNumber: 'MADEUP-200' }); // the order's only return
  await svc.applyMatchAction(u3, c.id, { action: 'link', returnId: r.id }); // 2100 of 4500
  await assert.rejects(svc.applyMatchAction(u3, b.id, { action: 'link', returnId: r.id }), /more than what is left/); // 4600
  await svc.applyMatchAction(u3, c.id, { action: 'reset' });
  await svc.applyMatchAction(u3, b.id, { action: 'link', returnId: r.id });
  await assert.rejects(svc.applyMatchAction(u3, c.id, { action: 'link', returnId: r.id }), /more than what is left/);
  const sum = await prisma.bankMatch.aggregate({ where: { userId: u3, kind: 'order_refund', refId: r.id }, _sum: { amountCents: true } });
  assert.equal(sum._sum.amountCents, 4500);
});

test('order bank history: charges, the refund of its return and the payout, oldest first, with totals; suggested rows that name it; nothing of other orders or users', async () => {
  const { mapped, row } = await setup3();
  const o = await prisma.order.create({ data: { userId: u3, platform: 'Made Up Shop', orderNumber: 'MADEUP-400', orderDate: new Date('2027-02-01T20:00:00Z'), cost: 60, salePrice: 70 } });
  const other = await prisma.order.create({ data: { userId: u3, platform: 'Made Up Shop', orderNumber: 'MADEUP-401', orderDate: new Date('2027-02-01T20:00:00Z'), cost: 10 } });
  const a = await row(mapped.id, 'oh1', -4000, '2027-02-03');
  const b = await row(mapped.id, 'oh2', -2000, '2027-02-02');
  await svc.applyMatchAction(u3, a.id, { action: 'link', orderId: o.id });
  await svc.applyMatchAction(u3, b.id, { action: 'link', orderId: o.id });
  const c = await row(mapped.id, 'oh3', -1000);
  await svc.applyMatchAction(u3, c.id, { action: 'link', orderId: other.id });
  const sale = await row(mapped.id, 'oh4', 7000, '2027-02-09');
  await svc.applyMatchAction(u3, sale.id, { action: 'link', orderId: o.id }); // no return yet: the sale's payment
  const r = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 15, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  const ref = await row(mapped.id, 'oh5', 1500, '2027-02-11');
  await svc.applyMatchAction(u3, ref.id, { action: 'link', returnId: r.id });
  const sug = await prisma.bankTransaction.create({ data: { userId: u3, bankAccountId: mapped.id, providerTxnId: 'oh6', source: 'ofx', postedDate: DAY, amountCents: -500, description: 'made up oh6', matchStatus: 'suggested', suggestion: JSON.stringify({ kind: 'order', orderIds: [o.id] }) } });
  await prisma.bankTransaction.create({ data: { userId: u3, bankAccountId: mapped.id, providerTxnId: 'oh7', source: 'ofx', postedDate: DAY, amountCents: -500, description: 'made up oh7', matchStatus: 'suggested', suggestion: JSON.stringify({ kind: 'order', orderIds: [Number(`${o.id}0`)] }) } }); // its id only contains this one
  const h = await loadOrderBankHistory(u3, o.id);
  assert.deepEqual(h.linked.map(x => [x.txnId, x.links.map(l => [l.kind, l.cents])]), [[b.id, [['order_charge', 2000]]], [a.id, [['order_charge', 4000]]], [sale.id, [['payout', 7000]]], [ref.id, [['order_refund', 1500]]]]);
  assert.equal(h.linked.find(x => x.txnId === ref.id)!.links[0].returnId, r.id);
  assert.equal(h.linked[0].account, 'Mapped checking');
  assert.deepEqual(h.totals, { charged: 6000, refunded: 1500, paid: 7000, cashback: 0 });
  assert.deepEqual(h.suggested.map(x => [x.txnId, x.kind]), [[sug.id, 'order']]);
  assert.deepEqual(h.linked.map(x => x.undoable), [true, true, false, false], 'only a whole charge is undone here');
  const none = await loadOrderBankHistory(u1, o.id);
  assert.deepEqual([none.linked.length, none.suggested.length, none.candidates.length], [0, 0, 0]);

  const near = await row(mapped.id, 'oh8', -6000, '2027-02-05'), close = await row(mapped.id, 'oh9', -5900, '2027-02-04');
  await row(mapped.id, 'oh10', -6000, '2027-05-01'); await row(mapped.id, 'oh11', 6000, '2027-02-05');
  assert.deepEqual((await loadOrderBankHistory(u3, o.id)).candidates.slice(0, 2).map(x => x.txnId), [near.id, close.id], 'money out around the order, the closest amount first');
  await svc.applyMatchAction(u3, a.id, { action: 'reset' });
  await svc.applyMatchAction(u3, near.id, { action: 'link', orderId: o.id });
  const now = await loadOrderBankHistory(u3, o.id);
  assert.deepEqual([now.linked.some(x => x.txnId === near.id), now.linked.some(x => x.txnId === a.id), now.candidates.some(x => x.txnId === a.id)], [true, false, true]);
});

test('mark several rows Personal at once; rows already linked are skipped', async () => {
  const { mapped, row } = await setup3();
  const a = await row(mapped.id, 'mp1', -100);
  const b = await row(mapped.id, 'mp2', -200);
  const done = await row(mapped.id, 'mp3', -300);
  await svc.applyMatchAction(u3, done.id, { action: 'personal' });
  const r = await svc.markPersonal(u3, [a.id, b.id, done.id]);
  assert.deepEqual(r, { ok: true, marked: 2, skipped: 1 });
  const links = await prisma.bankMatch.findMany({ where: { userId: u3, kind: 'personal' }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(links.map(l => [l.txnId, l.amountCents]), [[a.id, 100], [b.id, 200], [done.id, 300]]);
  assert.equal((await svc.markPersonal(u2, [a.id])).marked, 0); // another user's rows are not touched
});

test('Hide personal: the list filter drops rows linked Personal and keeps the rest', async () => {
  const { mapped, row } = await setup3();
  const keep = await row(mapped.id, 'hp1', -150);
  const mine = await row(mapped.id, 'hp2', -250);
  await svc.markPersonal(u3, [mine.id]);
  const ids = async (hidePersonal: boolean) =>
    (await prisma.bankTransaction.findMany({ where: svc.txnListWhere(u3, { accountId: mapped.id, hidePersonal }) })).map(r => r.id);
  const all = await ids(false);
  assert.ok(all.includes(keep.id) && all.includes(mine.id));
  const shown = await ids(true);
  assert.ok(shown.includes(keep.id));
  assert.ok(!shown.includes(mine.id));
  assert.equal((await prisma.bankTransaction.findMany({ where: svc.txnListWhere(u2, { hidePersonal: true }) })).some(r => r.id === keep.id), false);
});

test('Hide pending: the list filter drops rows the bank has not settled', async () => {
  const { mapped, row } = await setup3();
  const settled = await row(mapped.id, 'hq1', -150);
  const pend = await row(mapped.id, 'hq2', -250);
  await prisma.bankTransaction.update({ where: { id: pend.id }, data: { pending: true } });
  const ids = async (hidePending: boolean) =>
    (await prisma.bankTransaction.findMany({ where: svc.txnListWhere(u3, { accountId: mapped.id, hidePending }) })).map(r => r.id).sort((x, y) => x - y);
  assert.deepEqual(await ids(false), [settled.id, pend.id]);
  assert.deepEqual(await ids(true), [settled.id]);
});

test('transfer by hand: pairs two open rows of different accounts, both sides linked; refuses a mismatch or a linked row', async () => {
  const { mapped, unmapped, row } = await setup3();
  const out = await row(mapped.id, 'tr1', -30000);
  const into = await row(unmapped.id, 'tr2', 30000);
  const other = await row(unmapped.id, 'tr3', 40700);
  await assert.rejects(svc.applyMatchAction(u3, out.id, { action: 'transfer', partnerId: other.id }), /same amount/);
  await svc.applyMatchAction(u3, out.id, { action: 'transfer', partnerId: into.id });
  const links = await prisma.bankMatch.findMany({ where: { userId: u3, kind: 'transfer' }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(links.map(l => [l.txnId, l.refId, l.amountCents]), [[out.id, into.id, 30000], [into.id, out.id, 30000]]);
  const st = await prisma.bankTransaction.findMany({ where: { id: { in: [out.id, into.id] } }, select: { matchStatus: true } });
  assert.ok(st.every(x => x.matchStatus === 'matched'));
  await assert.rejects(svc.applyMatchAction(u3, other.id, { action: 'transfer', partnerId: out.id }), /already linked/);
});

test('Personal posts on a mapped account, Ignore is refused there (duplicate allowed, posts nothing), unmapped Ignore is fine', async () => {
  const { mapped, unmapped, row, la } = await setup3();
  const post = await import('./posting.ts');
  const svc2 = await import('../service.ts');
  const spend = await row(mapped.id, 'p1', -1234);
  const dup = await row(mapped.id, 'p2', -500);
  const away = await row(unmapped.id, 'p3', -700);
  // bank posting off: the link is made, nothing posts
  await svc.applyMatchAction(u3, spend.id, { action: 'personal' });
  assert.equal((await liveBank(u3)).length, 0);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: spend.id, kind: 'personal' } }), 1);
  // bank posting on: one balanced entry (draw), and a second run adds nothing
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  assert.equal(await post.bankPostingEnabled(u3), true);
  const r1 = await svc2.runReconcile(u3);
  assert.equal(r1.bank?.posted, 1);
  const e = await liveBank(u3);
  assert.equal(e.length, 1);
  assert.equal(e[0].sourceKey, `bank:${spend.id}`);
  assert.equal(e[0].lines.reduce((s, l) => s + l.amountCents, 0), 0);
  assert.equal(e[0].lines.find(l => l.accountId === la.id)?.amountCents, -1234);
  const r2 = await svc2.runReconcile(u3);
  assert.deepEqual([r2.bank?.posted, r2.bank?.reversed], [0, 0]);
  // Ignore on a mapped account is refused; as a duplicate it is allowed and posts nothing
  const dupBefore = (await prisma.bankTransaction.findUniqueOrThrow({ where: { id: dup.id } })).matchStatus;
  await assert.rejects(svc.applyMatchAction(u3, dup.id, { action: 'ignore' }), /in your books/);
  // still open ('suggested' is fine: it looks like the Personal row above) and exactly as it was before the refused call
  const dupAfter = (await prisma.bankTransaction.findUniqueOrThrow({ where: { id: dup.id } })).matchStatus;
  assert.ok(['unmatched', 'suggested'].includes(dupAfter));
  assert.equal(dupAfter, dupBefore);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: dup.id } }), 0);
  await svc.applyMatchAction(u3, dup.id, { action: 'ignore', duplicate: true });
  await svc.applyMatchAction(u3, away.id, { action: 'ignore' });
  assert.equal((await liveBank(u3)).length, 1);
  // undo: the entry is reversed
  await svc.applyMatchAction(u3, spend.id, { action: 'reset' });
  assert.equal((await liveBank(u3)).length, 0);
  assert.equal(await prisma.journalEntry.count({ where: { userId: u3, source: 'reversal', sourceKey: `bank:${spend.id}` } }), 1);
});

test('lock gate: a month that does not tie is refused; Lock anyway needs a reason and writes an audit row', async () => {
  const { mapped, row } = await setup3();
  const post = await import('./posting.ts');
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  const t = await row(mapped.id, 'g1', -2000, '2027-02-12'); // an open row, no statement balance
  const gate = await post.lockGate(u3, '2027-02', '2027-01-01');
  assert.equal(gate.ok, false);
  const refused = await post.lockMonth(u3, '2027-02', '2027-01-01');
  assert.equal(refused.ok, false);
  assert.equal(await prisma.periodLock.count({ where: { userId: u3 } }), 0);
  const noReason = await post.lockMonth(u3, '2027-02', '2027-01-01', { force: true, reason: '   ' });
  assert.equal(noReason.ok, false);
  const forced = await post.lockMonth(u3, '2027-02', '2027-01-01', { force: true, reason: 'statement not downloaded yet' });
  assert.deepEqual(forced, { ok: true, forced: true });
  assert.equal(await prisma.periodLock.count({ where: { userId: u3, month: '2027-02' } }), 1);
  const audit = await prisma.auditLog.findFirstOrThrow({ where: { userId: u3, action: 'lock_anyway' } });
  assert.equal(audit.entityId, '2027-02');
  assert.match(audit.after ?? '', /statement not downloaded yet/);
  // after linking the row and typing a matching statement balance, another month ties and locks without force
  await svc.applyMatchAction(u3, t.id, { action: 'personal' });
  await svc.setManualBalance(u3, mapped.id, '2027-03-31', -2000);
  await (await import('../service.ts')).runReconcile(u3);
  const g3 = await post.lockGate(u3, '2027-03', '2027-01-01');
  assert.equal(g3.ok, true, JSON.stringify(g3));
  assert.deepEqual(await post.lockMonth(u3, '2027-03', '2027-01-01'), { ok: true, forced: false });
  // a month before go-live never locks, even forced: the opening entry (dated 12-31) must not be redated into January
  const early = await post.lockMonth(u3, '2026-12', '2027-01-01', { force: true, reason: 'tidy up' });
  assert.equal(early.ok, false);
  assert.equal(await prisma.periodLock.count({ where: { userId: u3, month: '2026-12' } }), 0);
  void t;
});

test('bank posting off: the lock gate is skipped, and turning it off reverses what was posted', async () => {
  const { mapped, row } = await setup3();
  const post = await import('./posting.ts');
  const svc2 = await import('../service.ts');
  await row(mapped.id, 'off1', -900, '2027-04-10'); // an open row that would fail the gate
  const g = await post.lockGate(u3, '2027-04', '2027-01-01');
  assert.equal(g.ok, true);
  assert.equal(g.skipped, 'bank posting is off');
  const t = await row(mapped.id, 'off2', -300, '2027-04-11');
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  await svc.applyMatchAction(u3, t.id, { action: 'personal' });
  assert.equal((await liveBank(u3)).length, 1);
  await upsertSetting(u3, 'accounting.bankPosting', 'false');
  const r = await svc2.runReconcile(u3);
  assert.deepEqual([r.bank.posted, r.bank.reversed], [0, 1]);
  assert.equal((await liveBank(u3)).length, 0);
  const again = await svc2.runReconcile(u3);
  assert.deepEqual([again.bank.posted, again.bank.reversed], [0, 0]);
});

test('a link whose month is locked posts on the first open day after it', async () => {
  const { mapped, row } = await setup3();
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  await prisma.periodLock.create({ data: { userId: u3, month: '2027-02' } });
  const t = await row(mapped.id, 'lk1', -800, '2027-02-14');
  await svc.applyMatchAction(u3, t.id, { action: 'personal' });
  const e = await liveBank(u3);
  assert.equal(e.length, 1);
  assert.equal(e[0].date, '2027-03-01');
  assert.match(e[0].memo, /dated 2027-02-14/);
});

// ---- P3d: rules, cost entries from rows, cashback credits ----
const liveCost = (userId: number) => prisma.journalEntry.findMany({ where: { userId, source: 'cost', reversedAt: null }, include: { lines: true } });

test('a rule links matching open rows at once (matchedBy rule:<id>, hits counted); Undo sticks; a bad regex is refused and one stored anyway never throws', async () => {
  const { mapped, row } = await setup3();
  const t1 = await row(mapped.id, 'r1', -1500, '2027-02-10'); // description: "made up r1"
  const t2 = await row(mapped.id, 'r2', -700, '2027-02-11');
  await assert.rejects(svc.createRule(u3, { pattern: '(', isRegex: true, action: 'personal' }), /regular expression/);
  await assert.rejects(svc.createRule(u3, { pattern: 'made', action: 'ignore-ish' }), /unknown action/);
  await assert.rejects(svc.createRule(u3, { pattern: 'made', action: 'cost' }), /category/);
  await prisma.matchRule.create({ data: { userId: u3, pattern: '(', isRegex: true, action: 'personal' } }); // stored broken: never matches, never throws
  const rule = await svc.createRule(u3, { pattern: 'MADE UP R', sign: 'debit', maxCents: 1000, action: 'personal' });
  const a = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t1.id } });
  const b = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t2.id } });
  assert.equal(a.matchStatus, 'unmatched'); // over the max
  assert.equal(b.matchStatus, 'matched');
  const link = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: t2.id } });
  assert.deepEqual([link.kind, link.matchedBy, link.amountCents], ['personal', `rule:${rule.id}`, 700]);
  assert.equal((await prisma.matchRule.findUniqueOrThrow({ where: { id: rule.id } })).hits, 1);
  // Undo: the row stays out of the rules even after a re-run
  await svc.applyMatchAction(u3, t2.id, { action: 'reset' });
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t2.id } })).matchStatus, 'unmatched');
  assert.equal((await prisma.matchRule.findUniqueOrThrow({ where: { id: rule.id } })).hits, 1);
  // disabled rules do nothing; delete works and is per user
  await svc.updateRule(u3, rule.id, { enabled: false, maxCents: null });
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t1.id } })).matchStatus, 'unmatched');
  await assert.rejects(svc.deleteRule(u1, rule.id), /not found/);
  await svc.deleteRule(u3, rule.id);
  assert.equal(await prisma.matchRule.count({ where: { id: rule.id } }), 0);
});

test('rules: ignore acts on an unmapped account only; a clean transfer pair is left to the built-in rule; darkbloom posts Dr cash, Cr 1500', async () => {
  const { mapped, unmapped, row, la } = await setup3();
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  const svc2 = await import('../service.ts');
  const mine = await row(mapped.id, 'ig1', -300, '2027-02-10');
  const away = await row(unmapped.id, 'ig2', -300, '2027-02-10');
  await svc.createRule(u3, { pattern: 'made up ig', action: 'ignore' });
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: mine.id } })).matchStatus, 'unmatched');
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: away.id } })).matchStatus, 'ignored');
  // transfer_to: the built-in transfer pairing claims a clean pair first, so the rule stays out of it
  const out = await row(mapped.id, 'tx1', -5000, '2027-02-12');
  const inn = await row(unmapped.id, 'tx2', 5000, '2027-02-13');
  await svc.createRule(u3, { pattern: 'made up tx1', action: `transfer_to:${unmapped.id}` });
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: out.id } })).matchStatus, 'suggested');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: { in: [out.id, inn.id] } } }), 0);
  // darkbloom
  const pay = await row(mapped.id, 'db1', 9000, '2027-02-14');
  await svc.createRule(u3, { pattern: 'made up db1', action: 'darkbloom' });
  await svc2.runReconcile(u3);
  const e = await liveBank(u3);
  const dbEntry = e.find(x => x.sourceKey === `bank:${pay.id}`)!;
  assert.equal(dbEntry.lines.reduce((s, l) => s + l.amountCents, 0), 0);
  assert.equal(dbEntry.lines.find(l => l.accountId === la.id)?.amountCents, 9000);
  const key1500 = await prisma.ledgerAccount.findFirstOrThrow({ where: { userId: u3, systemKey: 'darkbloom_balance' } });
  assert.equal(dbEntry.lines.find(l => l.accountId === key1500.id)?.amountCents, -9000);
  const again = await svc2.runReconcile(u3);
  assert.deepEqual([again.bank.posted, again.bank.reversed], [0, 0]);
});

test('make a cost entry: a debit on a mapped account becomes a cost, the row links as cost and posts nothing; Undo voids the cost', async () => {
  const { mapped, unmapped, row } = await setup3();
  const svc2 = await import('../service.ts');
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  const t = await row(mapped.id, 'c1', -2500, '2027-02-10');
  await assert.rejects(svc.applyMatchAction(u3, t.id, { action: 'cost', category: 'nonsense' }), /category/);
  await svc.applyMatchAction(u3, t.id, { action: 'cost', category: 'postage' });
  const link = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: t.id } });
  assert.equal(link.kind, 'cost');
  const cost = await prisma.costEntry.findUniqueOrThrow({ where: { id: link.refId } });
  assert.deepEqual([cost.amountCents, cost.date, cost.category, cost.business, cost.vendor], [2500, '2027-02-10', 'postage', 'resell', 'made up c1']);
  assert.equal((await liveCost(u3)).length, 1); // the cost posts the expense
  assert.equal((await liveBank(u3)).length, 0); // the bank row posts nothing
  assert.equal((await svc2.runReconcile(u3)).costs.posted, 0);
  await svc.applyMatchAction(u3, t.id, { action: 'reset' });
  assert.equal((await prisma.costEntry.findUniqueOrThrow({ where: { id: cost.id } })).voidedAt != null, true);
  assert.equal((await liveCost(u3)).length, 0);
  // a credit, and a row on an account that is not in the books, cannot become a cost
  const inflow = await row(mapped.id, 'c2', 400, '2027-02-11');
  await assert.rejects(svc.applyMatchAction(u3, inflow.id, { action: 'cost', category: 'postage' }), /debit/);
  const away = await row(unmapped.id, 'c3', -400, '2027-02-11');
  await assert.rejects(svc.applyMatchAction(u3, away.id, { action: 'cost', category: 'postage' }), /not in your books/);
  assert.equal(await prisma.costEntry.count({ where: { userId: u3 } }), 1);
  // a cost rule does the same without asking
  await svc.createRule(u3, { pattern: 'made up c2x', action: 'cost', costCategory: 'software' });
  const r = await row(mapped.id, 'c2x', -1100, '2027-02-12');
  await svc.runMatching(u3);
  const l2 = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: r.id } });
  assert.deepEqual([l2.kind, l2.matchedBy.startsWith('rule:')], ['cost', true]);
  assert.equal((await liveCost(u3)).length, 1);
});

test('card cashback credit: suggested, accepted as a link, posts Dr card / Cr receivable once; an exact single order is only auto-accepted when autoMatch is on', async () => {
  const { row } = await setup3();
  const svc2 = await import('../service.ts');
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  const card = await prisma.creditCard.create({ data: { userId: u3, name: 'Cashback card', last4: '5555' } });
  const cardAcct = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:cb', name: 'Cashback card', kind: 'credit', last4: '5555', creditCardId: card.id } });
  const mk = (num: string, cashbackAmount: number, amexOfferDollars: number | null = null) =>
    prisma.order.create({ data: { userId: u3, platform: 'Acme', orderNumber: num, orderDate: new Date('2027-02-03T20:00:00Z'), cost: 100, cardId: card.id, cashbackAmount, amexOfferDollars } });
  const o1 = await mk('A-1', 5);
  await mk('A-2', 3, 4);
  const credit = await row(cardAcct.id, 'cb1', 500, '2027-03-02');
  await svc.runMatching(u3);
  const t = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: credit.id } });
  assert.equal(t.matchStatus, 'suggested');
  assert.equal(JSON.parse(t.suggestion!).kind, 'cashback');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: credit.id } }), 0); // autoMatch is off: never linked by itself
  await svc.applyMatchAction(u3, credit.id, { action: 'accept' });
  const link = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: credit.id } });
  assert.deepEqual([link.kind, link.refId, link.amountCents, link.note, link.matchedBy], ['cashback', o1.id, 500, 'cb=500', 'user']);
  const e = (await liveBank(u3)).find(x => x.sourceKey === `bank:${credit.id}`)!;
  assert.equal(e.lines.reduce((s, l) => s + l.amountCents, 0), 0);
  const recvAcct = await prisma.ledgerAccount.findFirstOrThrow({ where: { userId: u3, systemKey: 'cashback_card_recv' } });
  assert.equal(e.lines.find(l => l.accountId === recvAcct.id)?.amountCents, -500);
  const r2 = await svc2.runReconcile(u3);
  assert.deepEqual([r2.bank.posted, r2.bank.reversed], [0, 0]);
  // order 1 is cleared: the same amount is no longer offered; order 2 (3 + 4) is the open one
  const again = await row(cardAcct.id, 'cb2', 500, '2027-03-03');
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: again.id } })).matchStatus, 'unmatched');
  const both = await row(cardAcct.id, 'cb3', 700, '2027-03-03');
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: both.id } })).matchStatus, 'suggested');
  // with autoMatch on, the exact single-order credit links itself, badge-able as auto:cashback, and Undo still works
  await upsertSetting(u3, 'accounting.autoMatch', 'true');
  await svc.runMatching(u3);
  const auto = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: both.id } });
  assert.deepEqual([auto.note, auto.matchedBy], ['cb=300,ax=400', 'auto:cashback']);
  await svc.applyMatchAction(u3, both.id, { action: 'reset' });
  assert.equal(await prisma.bankMatch.count({ where: { txnId: both.id } }), 0);
  await svc.runMatching(u3);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: both.id } }), 0); // undone auto match is not redone
  await upsertSetting(u3, 'accounting.autoMatch', 'false');
});

test('portal cashback: only a rule marks the credit; it is suggested against portal receivables and posts Dr cash, Cr 1310', async () => {
  const { mapped, row, la } = await setup3();
  await upsertSetting(u3, 'accounting.bankPosting', 'true');
  const o = await prisma.order.create({ data: { userId: u3, platform: 'Acme', orderNumber: 'P-1', orderDate: new Date('2027-01-20T20:00:00Z'), cost: 100, portalCashback: 6 } });
  const pay = await row(mapped.id, 'por1', 600, '2027-03-05');
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: pay.id } })).matchStatus, 'unmatched'); // no rule, no portal guess
  await svc.createRule(u3, { pattern: 'made up por', sign: 'credit', action: 'cashback_portal' });
  const t = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: pay.id } });
  assert.equal(t.matchStatus, 'suggested');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: pay.id } }), 0);
  await svc.applyMatchAction(u3, pay.id, { action: 'accept' });
  const link = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: pay.id } });
  assert.deepEqual([link.kind, link.refId, link.note], ['cashback', o.id, 'portal']);
  const e = (await liveBank(u3)).find(x => x.sourceKey === `bank:${pay.id}`)!;
  const r1310 = await prisma.ledgerAccount.findFirstOrThrow({ where: { userId: u3, systemKey: 'cashback_portal_recv' } });
  assert.equal(e.lines.find(l => l.accountId === la.id)?.amountCents, 600);
  assert.equal(e.lines.find(l => l.accountId === r1310.id)?.amountCents, -600);
});

test('a hidden account: its rows leave the transactions list, the merchants list and rule matching until it is unhidden', async () => {
  const { unmapped, row } = await setup3();
  const hiddenAcct = await prisma.bankAccount.create({ data: { userId: u3, provider: 'ofx', providerAccountId: 'ofx:h3', name: 'Old brokerage', hidden: true } });
  const shown = await row(unmapped.id, 'hd1', -700, '2027-02-20');
  const gone = await row(hiddenAcct.id, 'hd2', -700, '2027-02-20');
  const ids = async (accountId?: number) => (await prisma.bankTransaction.findMany({ where: svc.txnListWhere(u3, { accountId }) })).map(r => r.id);
  assert.deepEqual(await ids(), [shown.id]);
  assert.deepEqual(await ids(hiddenAcct.id), []);
  const m = await svc.listMerchants(u3);
  assert.equal(m.groups.reduce((n, g) => n + g.count, 0), 1);
  assert.equal(m.groups.some(g => g.accounts.some(a => a.id === hiddenAcct.id)), false);
  await svc.createRule(u3, { pattern: 'made up hd', action: 'personal' });
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: shown.id } })).matchStatus, 'matched');
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: gone.id } })).matchStatus, 'unmatched');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: gone.id } }), 0);
  await prisma.bankAccount.update({ where: { id: hiddenAcct.id }, data: { hidden: false } });
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: gone.id } })).matchStatus, 'matched'); // unhidden: it is reviewed again
});

test('a closed account keeps its history; later rows are held out of matching; leftover is shown and written off; reopen puts it back', async () => {
  const { mapped, la, row } = await setup3();
  await svc.createRule(u3, { pattern: 'made up cl', action: 'personal' });
  const before = await row(mapped.id, 'cl1', -700, '2027-02-20');
  await prisma.bankAccount.update({ where: { id: mapped.id }, data: { balanceCents: 5000, balanceDate: '2027-02-19' } });
  await assert.rejects(svc.setAccountClosed(u3, mapped.id, '2027-02-19'), /before the last posted/);
  await svc.setAccountClosed(u3, mapped.id, '2027-02-25');
  assert.equal((await prisma.bankAccount.findUniqueOrThrow({ where: { id: mapped.id } })).closedOn, '2027-02-25');
  const after = await row(mapped.id, 'cl2', -700, '2027-03-05');
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: before.id } })).matchStatus, 'matched'); // on or before closedOn: still matched
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: after.id } })).matchStatus, 'unmatched'); // after: kept, left for review
  assert.equal(await prisma.bankTransaction.count({ where: { bankAccountId: mapped.id } }), 2);
  const left = await svc.closedLeftover(u3, mapped.id);
  assert.equal(left.leftoverCents, 4300);
  assert.equal(left.message, 'closed with $43.00 left - record where it went');
  // The ledger account is never deleted or hidden, and the month-end grid skips months after the close.
  assert.ok(await prisma.ledgerAccount.findUnique({ where: { id: la.id } }));
  const { reconcileGrid } = await import('./posting.ts');
  assert.equal((await reconcileGrid(u3, '2027-02', '2027-01-01')).some(r => r.accountId === mapped.id), true);
  assert.equal((await reconcileGrid(u3, '2027-04', '2027-01-01')).some(r => r.accountId === mapped.id), false);
  // Write-off settles it once: the entry moves the money out of the mapped account.
  await svc.writeOffClosedBalance(u3, mapped.id);
  assert.equal((await svc.closedLeftover(u3, mapped.id)).leftoverCents, 0);
  const wo = await prisma.journalEntry.findFirstOrThrow({ where: { userId: u3, sourceKey: `closed:${mapped.id}` }, include: { lines: true } });
  assert.equal(wo.lines.find(l => l.accountId === la.id)?.amountCents, -4300);
  await assert.rejects(svc.writeOffClosedBalance(u3, mapped.id), /nothing is left|already/);
  await svc.setAccountClosed(u3, mapped.id, null);
  assert.equal((await prisma.bankAccount.findUniqueOrThrow({ where: { id: mapped.id } })).closedOn, null);
  await svc.runMatching(u3);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: after.id } })).matchStatus, 'matched'); // reopened: reviewed again
});

test('a card closes and reopens with its bank account, from either side; its rows and orders stay', async () => {
  const { mapped, row } = await setup3();
  const card = await prisma.creditCard.create({ data: { userId: u3, name: 'Made-up closed card' } });
  await prisma.bankAccount.update({ where: { id: mapped.id }, data: { creditCardId: card.id } });
  await row(mapped.id, 'cc1', -700, '2027-02-20');
  const state = async () => [(await prisma.creditCard.findUniqueOrThrow({ where: { id: card.id } })).retiredAt != null, (await prisma.bankAccount.findUniqueOrThrow({ where: { id: mapped.id } })).closedOn != null];
  const shut = await svc.setAccountClosed(u3, mapped.id, '2027-02-25');
  assert.deepEqual([shut.kept, shut.from, shut.to, await state()], [1, '2027-02-20', '2027-02-20', [true, true]]);
  await svc.setCardClosed(u3, card.id, false);
  assert.deepEqual(await state(), [false, false]);
  await svc.setCardClosed(u3, card.id, true); // the last saved row may be later than today here: the close day is the later of the two
  assert.deepEqual(await state(), [true, true]);
  assert.equal(await prisma.bankTransaction.count({ where: { bankAccountId: mapped.id } }), 1);
  await assert.rejects(svc.setCardClosed(u1, card.id, true), /not found/);
  const bare = await prisma.creditCard.create({ data: { userId: u3, name: 'Made-up card with no feed' } });
  await svc.setCardClosed(u3, bare.id, true);
  assert.ok((await prisma.creditCard.findUniqueOrThrow({ where: { id: bare.id } })).retiredAt);
});

test('an account marked Personal sorts itself after a week, and a person\'s payment links to the order they pay for', async () => {
  const { mapped, unmapped, row } = await setup3();
  const ago = (n: number) => addDays(laDay(new Date()), -n), at = async (id: number) => { const t = await prisma.bankTransaction.findUniqueOrThrow({ where: { id }, include: { links: true } }); return [t.matchStatus, ...t.links.map(l => `${l.kind}:${l.refId}:${l.matchedBy}`)]; };
  const order = (salePrice: number, paidBy: string, more = {}) => prisma.order.create({ data: { userId: u3, platform: 'Made Up Mint', orderDate: new Date(`${ago(30)}T20:00:00Z`), cost: 20, salePrice, paidBy, ...more } });
  const pay = async (id: string, cents: number, who: string, day = ago(20)) => { const t = await row(mapped.id, id, cents, day); await prisma.bankTransaction.update({ where: { id: t.id }, data: { description: `ZELLE FROM ${who} DOE` } }); return t.id; };
  const one = await order(698, 'Pat'), twinA = await order(55, 'Pat'), twinB = await order(55, 'Pat'), early = await order(77, 'Pat'), marked = await order(45, 'Pat', { bgPaidAmount: 45, bgPaidAt: new Date(`${ago(19)}T20:00:00Z`) });
  const exact = await pay('pp1', 69800, 'PAT'), other = await pay('pp2', 69800, 'PATRICIA'), twin = await pay('pp3', 5500, 'PAT'), before = await pay('pp4', 7700, 'PAT', ago(40)), late = await pay('pp5', 4500, 'PAT');
  const old = (await row(mapped.id, 'pp6', -1234, ago(20))).id, fresh = (await row(mapped.id, 'pp7', -1235, ago(2))).id, nothing = (await row(mapped.id, 'pp9', 0, ago(20))).id, elsewhere = (await row(unmapped.id, 'pp8', -1236, ago(20))).id;
  await svc.runMatching(u3);
  assert.deepEqual(await at(exact), ['matched', `payout:${one.id}:auto:person`]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: one.id } })).bgPaidAmount, 698);
  assert.deepEqual(await at(late), ['matched', `payout:${marked.id}:auto:person`], 'an order already marked paid takes its deposit');
  for (const id of [other, twin, before, old]) assert.equal((await prisma.bankMatch.count({ where: { txnId: id } })), 0, `${id} is left alone`);
  for (const o of [twinA, twinB, early]) assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).bgPaidAmount, null);
  await svc.updateAccountAndBusiness(u3, mapped.id, { personal: true });
  for (const id of [old, nothing]) assert.deepEqual(await at(id), ['matched', 'personal:0:auto:account']);
  for (const id of [fresh, elsewhere]) assert.deepEqual(await at(id), ['unmatched']);
  assert.deepEqual(await at(exact), ['matched', `payout:${one.id}:auto:person`]);
});

test('a linked pending row re-issued under a new id keeps its links: rekeyed in place, or moved to a posted row stored earlier', async () => {
  const now = new Date('2026-12-20T20:00:00Z');
  const sync = async () => {
    await prisma.bankConnection.updateMany({ where: { userId: u1 }, data: { lastSyncAt: new Date(now.getTime() - 86400_000) } });
    return svc.syncSimpleFin(u1, { fetch: fakeFetch, now });
  };
  const body = (txns: unknown[]) => ({ errlist: [], connections: [], accounts: [{ id: 'A9', name: 'Spare Checking', conn_id: 'C1', currency: 'USD', balance: '50.00', 'balance-date': E('2026-12-19'), transactions: txns }] });
  const link = (txnId: number, cents: number) => prisma.$transaction([
    prisma.bankMatch.create({ data: { userId: u1, txnId, kind: 'personal', refId: 0, amountCents: cents } }),
    prisma.bankTransaction.update({ where: { id: txnId }, data: { matchStatus: 'matched' } }),
  ]);
  // two pending rows, the user links both
  accountsBody = body([
    { id: 'Q1', posted: 0, amount: '-12.00', description: 'FAKE CAFE', pending: true, transacted_at: E('2026-12-18') },
    { id: 'R1', posted: 0, amount: '-30.00', description: 'FAKE FUEL', pending: true, transacted_at: E('2026-12-18') },
  ]);
  await sync();
  const acct = await prisma.bankAccount.findFirstOrThrow({ where: { userId: u1, providerAccountId: 'A9' } });
  const rowsOf = () => prisma.bankTransaction.findMany({ where: { bankAccountId: acct.id }, orderBy: { id: 'asc' } });
  const [q, r] = await rowsOf();
  await link(q.id, 1200); await link(r.id, 3000);
  // the cafe row posts under a new id with a tip
  accountsBody = body([
    { id: 'Q2', posted: E('2026-12-19'), amount: '-14.00', description: 'FAKE CAFE 0042' },
    { id: 'R1', posted: 0, amount: '-30.00', description: 'FAKE FUEL', pending: true, transacted_at: E('2026-12-18') },
  ]);
  const s = await sync();
  assert.equal(s.inserted, 0);
  let rows = await rowsOf();
  assert.equal(rows.length, 2);
  const q2 = rows.find(x => x.id === q.id)!;
  assert.deepEqual([q2.providerTxnId, q2.pending, q2.amountCents, q2.matchStatus], ['Q2', false, -1400, 'matched']);
  const ql = await prisma.bankMatch.findMany({ where: { txnId: q.id } });
  assert.deepEqual(ql.map(l => [l.kind, l.amountCents]), [['personal', 1200]]); // the link amount is not rewritten
  // the fuel row vanishes while its posted twin arrives in the same batch as a row we already stored: store it first, then re-issue
  const old = await prisma.bankTransaction.create({ data: { userId: u1, bankAccountId: acct.id, providerTxnId: 'R2', source: 'simplefin', postedDate: '2026-12-19', amountCents: -3000, description: 'FAKE FUEL 77', pending: false } });
  accountsBody = body([{ id: 'R2', posted: E('2026-12-19'), amount: '-30.00', description: 'FAKE FUEL 77' }]);
  const s2 = await sync();
  assert.equal(s2.moved, 1);
  rows = await rowsOf();
  assert.deepEqual(rows.map(x => x.id).sort(), [q.id, old.id].sort()); // the pending fuel row is gone
  const moved = await prisma.bankMatch.findMany({ where: { txnId: old.id } });
  assert.deepEqual(moved.map(l => [l.kind, l.amountCents]), [['personal', 3000]]);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: old.id } })).matchStatus, 'matched');
  // the twin already has links of its own: the pending row stays, nothing is double linked
  const p3 = await prisma.bankTransaction.create({ data: { userId: u1, bankAccountId: acct.id, providerTxnId: 'S1', source: 'simplefin', postedDate: '2026-12-19', amountCents: -800, description: 'FAKE BAKERY', pending: true } });
  const t3 = await prisma.bankTransaction.create({ data: { userId: u1, bankAccountId: acct.id, providerTxnId: 'S2', source: 'simplefin', postedDate: '2026-12-19', amountCents: -800, description: 'FAKE BAKERY 9', pending: false } });
  await link(p3.id, 800); await link(t3.id, 800);
  accountsBody = body([{ id: 'S2', posted: E('2026-12-19'), amount: '-8.00', description: 'FAKE BAKERY 9' }, { id: 'Q2', posted: E('2026-12-19'), amount: '-14.00', description: 'FAKE CAFE 0042' }, { id: 'R2', posted: E('2026-12-19'), amount: '-30.00', description: 'FAKE FUEL 77' }]);
  await sync();
  assert.equal(await prisma.bankTransaction.count({ where: { id: p3.id } }), 1);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t3.id } }), 1);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: p3.id } }), 1);
});

test('an account the bridge starts sending later gets its history back to 2026-01-01 once; scheduled syncs keep to the 6-hour slots', async () => {
  const u4 = (await prisma.user.create({ data: { name: 'four' } })).id;
  await upsertSetting(u4, 'accounting.enabled', 'true');
  const urls: string[] = [];
  let accts: { id: string; txns: { id: string; day: string; amount: string; pending?: boolean }[] }[] = [];
  const dated = async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return resp(200, ACCESS);
    urls.push(url);
    const q = new URL(url).searchParams;
    const from = Number(q.get('start-date')), to = Number(q.get('end-date')), only = q.getAll('account');
    return resp(200, JSON.stringify({ errlist: [], connections: [], accounts: accts.filter(a => !only.length || only.includes(a.id)).map(a => ({
      id: a.id, name: `Fake ${a.id}`, conn_id: 'C9', currency: 'USD', balance: '0.00', 'balance-date': E('2026-11-19'),
      transactions: a.txns.filter(t => E(t.day) >= from && E(t.day) < to).map(t => t.pending
        ? { id: t.id, posted: 0, pending: true, transacted_at: E(t.day), amount: t.amount, description: `FAKE ${t.id}` }
        : { id: t.id, posted: E(t.day), amount: t.amount, description: `FAKE ${t.id}` }),
    })) }));
  };
  await svc.connectSimpleFin(u4, TOKEN, { fetch: dated });
  const conn = () => prisma.bankConnection.findFirstOrThrow({ where: { userId: u4 } });
  const days = async (pid: string) => {
    const a = await prisma.bankAccount.findFirstOrThrow({ where: { userId: u4, providerAccountId: pid } });
    return (await prisma.bankTransaction.findMany({ where: { bankAccountId: a.id }, orderBy: { postedDate: 'asc' } })).map(t => t.postedDate);
  };
  // first sync: a year back for the one account it sends; no extra history request
  accts = [{ id: 'H1', txns: [{ id: 'h1a', day: '2026-02-10', amount: '-5.00' }, { id: 'h1b', day: '2026-11-18', amount: '-6.00' }] }];
  const t0 = new Date('2026-11-19T20:00:00Z');
  await svc.syncSimpleFin(u4, { fetch: dated, now: t0 });
  assert.ok(urls.length > 1 && urls.every(u => !u.includes('account=')));
  assert.deepEqual(await days('H1'), ['2026-02-10', '2026-11-18']);
  // a card shows up a day later: this sync's short window, then its history in its own requests
  // h2p: a hold dated on the first day of the 30-day live window for an 11-20 sync, so only the live window brings it in (the history requests end the day before)
  accts.push({ id: 'H2', txns: [{ id: 'h2a', day: '2026-03-05', amount: '-70.00' }, { id: 'h2p', day: '2026-10-20', amount: '-9.00', pending: true }, { id: 'h2b', day: '2026-11-19', amount: '-8.00' }] });
  urls.length = 0;
  const t1 = new Date(t0.getTime() + 86400_000);
  const s1 = await svc.syncSimpleFin(u4, { fetch: dated, now: t1 });
  const hist = urls.filter(u => u.includes('account='));
  assert.equal(urls.length - hist.length, 1);
  assert.ok(hist.length >= 1 && hist.every(u => /account=H2(&|$)/.test(u) && !u.includes('account=H1')));
  assert.match(hist[0], new RegExp(`start-date=${Date.parse('2026-01-01T00:00:00Z') / 1000}`));
  assert.equal(s1.requests, urls.length);
  assert.deepEqual(await days('H2'), ['2026-03-05', '2026-10-20', '2026-11-19']);
  // done once: the next sync asks for no history
  urls.length = 0;
  await svc.syncSimpleFin(u4, { fetch: dated, now: new Date(t1.getTime() + 6 * 3600_000) });
  assert.equal(urls.filter(u => u.includes('account=')).length, 0);

  // scheduled: nothing inside the slot of the last sync (a restart changes nothing), one sync in a new slot, no retry in it
  const last = (await conn()).lastSyncAt!;
  urls.length = 0;
  await svc.syncAllBankUsers(new Date(last.getTime() + 60_000), { fetch: dated });
  assert.equal((await conn()).lastSyncAt!.getTime(), last.getTime());
  const later = new Date(last.getTime() + 6 * 3600_000);
  await svc.syncAllBankUsers(later, { fetch: dated });
  assert.equal((await conn()).lastSyncAt!.getTime(), later.getTime());
  await prisma.bankConnection.updateMany({ where: { userId: u4 }, data: { lastSyncAt: last } });
  await svc.syncAllBankUsers(later, { fetch: dated }); // already tried this slot
  assert.equal((await conn()).lastSyncAt!.getTime(), last.getTime());
});

test('history pull: retried on a bridge-wide error or an empty answer, at most 3 attempts, done at once with rows and no error', async () => {
  const u5 = (await prisma.user.create({ data: { name: 'five' } })).id;
  await upsertSetting(u5, 'accounting.enabled', 'true');
  let mode: 'wideError' | 'empty' | 'rows' | 'acctError' | 'connError' | 'otherConn' = 'wideError';
  const ERRS: Record<string, unknown[]> = {
    wideError: [{ code: 'gen.api', msg: 'bridge down' }],
    acctError: [{ code: 'act.api', msg: 'account stale', account_id: 'R1' }],
    connError: [{ code: 'con.auth', msg: 'sign in again', conn_id: 'C9' }],
    otherConn: [{ code: 'con.auth', msg: 'sign in again', conn_id: 'C8' }],
  };
  let histCalls = 0;
  const f = async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST') return resp(200, ACCESS);
    const q = new URL(url).searchParams;
    const hist = q.getAll('account').length > 0;
    if (hist && q.get('start-date') === String(Date.parse('2026-01-01T00:00:00Z') / 1000)) histCalls++; // one per pull; a pull is split into several requests
    const rows = hist && mode !== 'empty';
    const txns = rows ? [{ id: 'r1', posted: E('2026-03-05'), amount: '-1.00', description: 'FAKE r1' }] : [];
    return resp(200, JSON.stringify({ errlist: hist ? (ERRS[mode] ?? []) : [], connections: [], accounts: [
      { id: 'R1', name: 'Fake R1', conn_id: 'C9', currency: 'USD', balance: '0.00', 'balance-date': E('2026-11-19'), transactions: txns }] }));
  };
  await svc.connectSimpleFin(u5, TOKEN, { fetch: f });
  await svc.syncSimpleFin(u5, { fetch: f, now: new Date('2026-11-19T20:00:00Z') }); // first sync: its own window counts as the history
  await prisma.setting.deleteMany({ where: { userId: u5, key: 'bank.simplefin.history.v2' } }); // as after the v2 key change
  const at = (h: number) => svc.syncSimpleFin(u5, { fetch: f, now: new Date(Date.parse('2026-11-20T00:00:00Z') + h * 3600_000) });
  await at(20); assert.equal(histCalls, 1); // rows, but a bridge-wide error: attempt 1
  mode = 'empty';
  await at(30); assert.equal(histCalls, 2); // empty, no error: attempt 2
  await at(36); assert.equal(histCalls, 3); // attempt 3, then given up
  await at(42); assert.equal(histCalls, 3);
  // an account with rows and no error is done after one pull
  await prisma.setting.deleteMany({ where: { userId: u5, key: 'bank.simplefin.history.v2' } });
  mode = 'rows';
  await at(48); assert.equal(histCalls, 4);
  await at(54); assert.equal(histCalls, 4);
  // with rows: an error naming the account, or its connection without an account, holds it open; another connection's does not
  let h = 54;
  for (const [m, pulls] of [['acctError', 2], ['connError', 2], ['otherConn', 1]] as const) {
    await prisma.setting.deleteMany({ where: { userId: u5, key: 'bank.simplefin.history.v2' } });
    mode = m;
    const before: number = histCalls; // annotated: the strict assert in the loop makes TS infer it circularly (TS7022)
    await at(h += 12); await at(h += 12); // 12h apart: two pulls stay inside the 24-a-day request budget
    assert.equal(histCalls - before, pulls, m);
  }
});

test('paidBy: a helper pays the order, so group and gift card rules step aside; unchanged when null', async () => {
  const { orderState } = await import('../orderPostings.ts');
  const base = { id: 1, platform: 'Amazon', orderDate: '2026-01-02', cost: 50, shippingCost: 0, salePrice: 60, buyerId: 1, cardId: 1, cashbackAmount: 0, portalCashback: null, amexOfferDollars: null, bgPaidAmount: null, bfmrStatus: null, lost: false, cancelled: false, ignoredByRule: false, giftCards: [], returns: [] };
  const now = new Date('2026-02-01T00:00:00Z');
  const gift = { ...base, platform: 'CardCenter', giftCards: [{ value: 50, ccSubmittedAt: null, ccPaymentStatus: null, ccPaymentDueAt: null }] };
  assert.deepEqual(orderState({ ...gift, paidBy: 'Helper' }, now), { sold: true, paid: false, finalPay: false, lost: false });
  assert.equal(orderState({ ...gift, paidBy: 'Helper', bgPaidAmount: 60 }, now).paid, true);
  assert.equal(orderState({ ...gift, paidBy: null }, now).sold, false);
  const so = { id: 1, cancelled: false, salePrice: 60, bgPaidAmount: null, bgExpectedPayout: 55, bfmrStatus: 'pending', platform: 'Amazon' };
  assert.equal(svc.saleMarkRefusal({ ...so, paidBy: 'Helper' }, 0), null);
  assert.equal(svc.saleMarkRefusal({ ...so, paidBy: 'Helper', platform: 'CardCenter' }, 2), null);
  assert.match(svc.saleMarkRefusal({ ...so, paidBy: null }, 0)!, /group marks it paid/);
  assert.match(svc.saleMarkRefusal({ ...so, bgExpectedPayout: null, bfmrStatus: null, platform: 'CardCenter' }, 2)!, /gift card/);
});

test('List filter: unmatched lists the suggested rows too, suggested only those', async () => {
  const { mapped, row } = await setup3();
  const open = await row(mapped.id, 'uo1', -150);
  const sugg = await row(mapped.id, 'uo2', -250);
  const done = await row(mapped.id, 'uo3', -350);
  await prisma.bankTransaction.update({ where: { id: sugg.id }, data: { matchStatus: 'suggested' } });
  await prisma.bankTransaction.update({ where: { id: done.id }, data: { matchStatus: 'matched' } });
  const ids = async (status: string) =>
    (await prisma.bankTransaction.findMany({ where: svc.txnListWhere(u3, { accountId: mapped.id, status }) })).map(r => r.id).sort((x, y) => x - y);
  assert.deepEqual(await ids('unmatched'), [open.id, sugg.id]);
  assert.deepEqual(await ids('suggested'), [sugg.id]);
});
