// DB-level tests: commissions owed on orders (create / edit / delete while unpaid, bank link, postings, user scoping). Made-up data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'commission-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const bank = await import('./bank/service.ts');
const books = await import('./service.ts');
const svc = await import('./commissionService.ts');
const audit = await import('./bank/auditLoad.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date('2027-03-20T20:00:00Z');
async function setup() {
  const u = (await prisma.user.create({ data: { name: `commission ${Math.random()}` } })).id;
  for (const [k, v] of [['accounting.enabled', 'true'], ['accounting.goLive', '2027-01-01'], ['accounting.bankPosting', 'true']]) await upsertSetting(u, k, v);
  const la = await prisma.ledgerAccount.create({ data: { userId: u, code: '1010', name: 'Checking', type: 'asset', business: 'resell' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `ofx:${u}`, name: 'Checking', ledgerAccountId: la.id } });
  const order = await prisma.order.create({ data: { userId: u, platform: 'Acme', orderNumber: `MADEUP-${u}`, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 100, salePrice: 130 } });
  const row = (id: string, amountCents: number, postedDate = '2027-02-10') => prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate, amountCents, description: 'ZELLE PAYMENT TO EXAMPLE' } });
  return { u, la, acct, order, row };
}
/** Net balance of a ledger account (every line, reversals included). */
async function bal(u: number, key: string) {
  return (await prisma.journalLine.aggregate({ _sum: { amountCents: true }, where: { account: { userId: u, systemKey: key } } }))._sum.amountCents ?? 0;
}
const status = (e: unknown) => (e as { status?: number }).status;
const rejects = (p: Promise<unknown>, st: number) => assert.rejects(p, e => status(e) === st);
const link = (u: number, txnId: number, commissionId: number) => bank.applyMatchAction(u, txnId, { action: 'commission', commissionId });

test('create validates, scopes the order to the user, posts expense and payable', async () => {
  const a = await setup(), b = await setup();
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 0, payee: 'Example Payee' }), 400);
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 10.5, payee: 'Example Payee' }), 400);
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: '' }), 400);
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'x'.repeat(81) }), 400);
  await rejects(svc.createCommission(b.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' }), 404); // someone else's order
  assert.equal(await prisma.orderCommission.count(), 0);
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  assert.equal(await bal(a.u, 'exp_commissions'), 1000);
  assert.equal(await bal(a.u, 'commissions_payable'), -1000);
  const l = await prisma.journalLine.findMany({ where: { account: { userId: a.u, systemKey: 'exp_commissions' } } });
  assert.deepEqual(l.map(x => x.orderId), [a.order.id]);
  const list = await svc.listCommissions(a.u);
  assert.deepEqual(list.owed.map(x => [x.id, x.amountCents, x.payee, x.paid]), [[c.id, 1000, 'Example Payee', false]]);
  assert.equal((await svc.listCommissions(b.u)).owed.length, 0, 'another user sees none');
  const r = await books.runReconcile(a.u, NOW);
  assert.deepEqual([r.commissions.posted, r.commissions.reversed], [0, 0], 'a second run changes nothing');
});

test('edit reposts the entry; delete reverses it; both are user scoped', async () => {
  const a = await setup(), b = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  await rejects(svc.updateCommission(b.u, c.id, { amountCents: 1 }), 404);
  await rejects(svc.deleteCommission(b.u, c.id), 404);
  await rejects(svc.updateCommission(a.u, c.id, {}), 400);
  const e = await svc.updateCommission(a.u, c.id, { amountCents: 1500, payee: 'Other Example' });
  assert.deepEqual([e.amountCents, e.payee], [1500, 'Other Example']);
  assert.equal(await bal(a.u, 'exp_commissions'), 1500);
  assert.equal(await bal(a.u, 'commissions_payable'), -1500);
  await svc.deleteCommission(a.u, c.id);
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 0);
  assert.equal(await bal(a.u, 'exp_commissions'), 0);
  assert.equal(await bal(a.u, 'commissions_payable'), 0);
});

test('bank link: exact amount only, marks paid, no second expense, edit/delete refused, undo makes it unpaid again', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  const wrong = await a.row('w', -900), credit = await a.row('cr', 1000), ok = await a.row('ok', -1000), again = await a.row('again', -1000);
  await rejects(link(a.u, wrong.id, c.id), 409);
  await rejects(link(a.u, credit.id, c.id), 400);
  await rejects(link(a.u, ok.id, 99999), 404);
  assert.equal((await svc.listCommissions(a.u)).owed.length, 1, 'refused links changed nothing');

  await link(a.u, ok.id, c.id);
  const paid = (await svc.listCommissions(a.u)).paid;
  assert.deepEqual(paid.map(x => [x.id, x.paidDate, x.paidTxnId]), [[c.id, '2027-02-10', ok.id]]);
  assert.equal(await bal(a.u, 'exp_commissions'), 1000, 'the expense is counted once');
  assert.equal(await bal(a.u, 'commissions_payable'), 0, 'the payable is cleared');
  const cash = await prisma.journalLine.aggregate({ _sum: { amountCents: true }, where: { accountId: a.la.id } });
  assert.equal(cash._sum.amountCents, -1000);

  await rejects(link(a.u, again.id, c.id), 409); // already paid
  await rejects(svc.updateCommission(a.u, c.id, { amountCents: 2000 }), 409);
  await rejects(svc.updateCommission(a.u, c.id, { payee: 'Other Example' }), 409);
  await rejects(svc.deleteCommission(a.u, c.id), 409);
  assert.equal((await prisma.orderCommission.findUniqueOrThrow({ where: { id: c.id } })).amountCents, 1000);

  await bank.applyMatchAction(a.u, ok.id, { action: 'reset' });
  assert.equal((await svc.listCommissions(a.u)).owed.length, 1, 'undo: unpaid again');
  assert.equal(await bal(a.u, 'exp_commissions'), 1000);
  assert.equal(await bal(a.u, 'commissions_payable'), -1000, 'the payable is open again');
  const cash2 = await prisma.journalLine.aggregate({ _sum: { amountCents: true }, where: { accountId: a.la.id } });
  assert.equal(cash2._sum.amountCents ?? 0, 0, 'the bank posting is reversed');
  const e = await svc.updateCommission(a.u, c.id, { amountCents: 1200 });
  assert.equal(e.amountCents, 1200);
  await svc.deleteCommission(a.u, c.id);
  assert.equal(await bal(a.u, 'exp_commissions'), 0);
});

test("a user cannot link their bank row to another user's commission", async () => {
  const a = await setup(), b = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  const r = await b.row('x', -1000);
  await rejects(link(b.u, r.id, c.id), 404);
  await rejects(link(a.u, r.id, c.id), 404); // and not through the owner's id on someone else's row
  assert.equal(await prisma.bankMatch.count({ where: { kind: 'commission', userId: { in: [a.u, b.u] } } }), 0);
  assert.equal((await svc.listCommissions(a.u)).owed.length, 1);
});

test('payee totals cover the year; deleting the order after payment leaves the payment as the one expense', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 400, payee: 'example payee', date: '2027-02-03' });
  const r = await a.row('t', -1000);
  await link(a.u, r.id, c.id);
  const t = (await svc.listCommissions(a.u, { year: 2027 })).payees;
  assert.deepEqual(t, [{ payee: 'Example Payee', paidCents: 1000, owedCents: 400, count: 2 }]);
  await prisma.order.delete({ where: { id: a.order.id } });
  await books.runReconcile(a.u, NOW);
  assert.equal(await bal(a.u, 'exp_commissions'), 1000, 'one expense: the payment');
  assert.equal(await bal(a.u, 'commissions_payable'), 0);
});

// ---- review fix round 1 ----
const cashBal = async (a: Awaited<ReturnType<typeof setup>>) => (await prisma.journalLine.aggregate({ _sum: { amountCents: true }, where: { accountId: a.la.id } }))._sum.amountCents ?? 0;

test('a bank row dated before go-live cannot pay a commission recorded after it (409, nothing linked, payable stays open once)', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  const early = await a.row('early', -1000, '2026-12-20');
  await assert.rejects(link(a.u, early.id, c.id), e => status(e) === 409 && /before the books started/.test((e as Error).message));
  assert.equal(await prisma.bankMatch.count({ where: { userId: a.u, kind: 'commission' } }), 0);
  assert.equal((await svc.listCommissions(a.u)).owed.length, 1);
  assert.equal(await bal(a.u, 'commissions_payable'), -1000);
  assert.equal((await svc.listCommissions(a.u)).goLive, '2027-01-01', 'the list carries go-live so the menu can hide such rows');
  const later = await a.row('later', -1000, '2027-01-15'); // after go-live, before the commission date: allowed, books stay consistent
  await link(a.u, later.id, c.id);
  assert.equal(await bal(a.u, 'commissions_payable'), 0);
  assert.equal(await bal(a.u, 'exp_commissions'), 1000);
});

test('a commission dated before go-live is still payable by any row, clearing opening balance equity (nothing double counted)', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2026-12-15' });
  assert.equal(await bal(a.u, 'exp_commissions'), 0, 'dated before go-live: the opening carried it');
  const r = await a.row('pre', -1000, '2027-02-10');
  await link(a.u, r.id, c.id);
  assert.equal(await bal(a.u, 'exp_commissions'), 0);
  assert.equal(await bal(a.u, 'opening_balance_equity'), 1000);
  const pre = await a.row('pre2', -700, '2026-12-20');
  const c2 = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 700, payee: 'Example Payee', date: '2026-12-16' });
  await link(a.u, pre.id, c2.id); // both before go-live: allowed, nothing posts at all
  assert.equal(await bal(a.u, 'opening_balance_equity'), 1000);
});

test('bank posting off: linking is refused (409) rather than leaving the payable open behind a "paid" commission', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  await upsertSetting(a.u, 'accounting.bankPosting', 'false');
  const r = await a.row('off', -1000);
  await assert.rejects(link(a.u, r.id, c.id), e => status(e) === 409 && /bank posting is off/.test((e as Error).message));
  assert.equal((await svc.listCommissions(a.u)).paid.length, 0);
  assert.equal(await bal(a.u, 'commissions_payable'), -1000);
  await upsertSetting(a.u, 'accounting.bankPosting', 'true');
  await link(a.u, r.id, c.id);
  assert.equal(await bal(a.u, 'commissions_payable'), 0);
});

test('the commission date defaults to the order day, is validated, and the books entry carries it', async () => {
  const a = await setup(); // order day 2027-02-01
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2026-13-45' }), 400);
  await rejects(svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-30' }), 400);
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 0);
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  assert.equal(c.date, '2027-02-01', 'earned date = the order day, not today');
  const e = await prisma.journalEntry.findFirstOrThrow({ where: { userId: a.u, sourceKey: `commission:${c.id}` } });
  assert.equal(e.date, '2027-02-01', 'the books expense is in the order month, like analytics');
  const d = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 500, payee: 'Example Payee', date: '2027-03-05' });
  assert.equal(d.date, '2027-03-05');
  await rejects(svc.updateCommission(a.u, d.id, { date: '2027-02-30' }), 400);
  assert.equal((await svc.updateCommission(a.u, d.id, { date: '2027-03-06' })).date, '2027-03-06');
  assert.equal((await prisma.journalEntry.findFirstOrThrow({ where: { userId: a.u, sourceKey: `commission:${d.id}`, reversedAt: null, reversesId: null } })).date, '2027-03-06', 'reposted on the new day (the old one is reversed)');
});

test('deleting an order with a PAID commission is refused; undo the link and it goes, reversing the unpaid ones at once', async () => {
  const a = await setup();
  const paid = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  const unpaid = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 400, payee: 'Example Payee' });
  const r = await a.row('p', -1000);
  await link(a.u, r.id, paid.id);
  let worked = false;
  await assert.rejects(svc.deleteOrdersGuarded(a.u, async () => [a.order.id], async () => { worked = true; }), e => status(e) === 409 && /undo its bank link/.test((e as Error).message));
  assert.equal(worked, false, 'nothing ran');
  assert.equal(await prisma.order.count({ where: { id: a.order.id } }), 1);
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 2);

  await bank.applyMatchAction(a.u, r.id, { action: 'reset' });
  await svc.deleteOrdersGuarded(a.u, async () => [a.order.id], async () => { await prisma.order.delete({ where: { id: a.order.id } }); });
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 0, 'the unpaid ones cascaded');
  assert.equal(await bal(a.u, 'exp_commissions'), 0, 'their expense was reversed without waiting for the timer');
  assert.equal(await bal(a.u, 'commissions_payable'), 0);
  void unpaid;
});

test('delete-all is refused as a whole when any order has a paid commission, naming the count', async () => {
  const a = await setup();
  const o2 = await prisma.order.create({ data: { userId: a.u, platform: 'Acme', orderNumber: `MADEUP-B-${a.u}`, orderDate: new Date('2027-02-03T20:00:00Z'), cost: 50, salePrice: 70 } });
  const c1 = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  await svc.createCommission(a.u, { orderId: o2.id, amountCents: 300, payee: 'Example Payee' });
  await link(a.u, (await a.row('p', -1000)).id, c1.id);
  const all = () => svc.deleteOrdersGuarded(a.u, async () => (await prisma.order.findMany({ where: { userId: a.u }, select: { id: true } })).map(o => o.id), async ids => (await prisma.order.deleteMany({ where: { id: { in: ids } } })).count, true);
  await assert.rejects(all(), e => status(e) === 409 && /^1 paid commission /.test((e as Error).message));
  assert.equal(await prisma.order.count({ where: { userId: a.u } }), 2, 'neither order was deleted');
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 2);
  assert.equal(await bal(a.u, 'commissions_payable'), -300);
});

test('the bank audit flags a commission link whose commission no longer exists', async () => {
  const a = await setup();
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  const r = await a.row('d', -1000);
  await link(a.u, r.id, c.id);
  assert.equal((await audit.openFindings(a.u)).findings.filter(f => f.code === 'dangling_commission').length, 0, 'a live link is fine');
  await prisma.orderCommission.delete({ where: { id: c.id } }); // legacy data: a paid commission wiped by an order delete
  const f = (await audit.openFindings(a.u)).findings.filter(x => x.code === 'dangling_commission');
  assert.deepEqual(f.map(x => [x.kind, x.severity, x.txnIds]), [['integrity', 'problem', [r.id]]]);
});

test('a retried POST of the same commission makes a second one (no idempotency key; documented); the extra can be deleted while unpaid', async () => {
  const a = await setup();
  const body = { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' };
  const first = await svc.createCommission(a.u, body), second = await svc.createCommission(a.u, body);
  assert.notEqual(first.id, second.id);
  assert.equal(await bal(a.u, 'commissions_payable'), -2000);
  await svc.deleteCommission(a.u, second.id);
  assert.equal(await bal(a.u, 'commissions_payable'), -1000);
});

test('batch-delete and blocked-delete: a paid commission refuses the whole delete (409); unpaid ones cascade and reverse at once', async () => {
  const a = await setup();
  const o2 = await prisma.order.create({ data: { userId: a.u, platform: 'Acme', orderNumber: `MADEUP-B-${a.u}`, orderDate: new Date('2027-02-03T20:00:00Z'), cost: 5, salePrice: 7 } });
  const c1 = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  await svc.createCommission(a.u, { orderId: o2.id, amountCents: 300, payee: 'Example Payee' });
  await link(a.u, (await a.row('p', -1000)).id, c1.id);
  // the exact shape both routes use: pick the ids, delete exactly those
  const ids = [a.order.id, o2.id];
  const del = () => svc.deleteOrdersGuarded(a.u, async () => ids, async picked => (await prisma.order.deleteMany({ where: { id: { in: picked }, userId: a.u } })).count, true);
  await assert.rejects(del(), e => status(e) === 409 && /^1 paid commission /.test((e as Error).message));
  assert.equal(await prisma.order.count({ where: { userId: a.u } }), 2, 'nothing deleted');
  assert.equal((await svc.listCommissions(a.u, { year: 2027 })).payees[0]?.paidCents, 1000, 'the payee paid total is intact');
  await prisma.bankMatch.deleteMany({ where: { userId: a.u } });
  assert.equal(await del(), 2);
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 0);
  assert.equal(await bal(a.u, 'commissions_payable'), 0, 'unpaid postings reversed at once');
});

test('delete-all deletes only the ids it checked: an order unlocked in between keeps its paid commission', async () => {
  const a = await setup();
  await prisma.order.update({ where: { id: a.order.id }, data: { locked: true } });
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee' });
  await link(a.u, (await a.row('p', -1000)).id, c.id);
  const where = { userId: a.u, locked: false };
  await svc.deleteOrdersGuarded(a.u, async () => (await prisma.order.findMany({ where, select: { id: true } })).map(o => o.id), async ids => {
    await prisma.order.update({ where: { id: a.order.id }, data: { locked: false } }); // concurrent unlock while photos move
    return (await prisma.order.deleteMany({ where: { ...where, id: { in: ids } } })).count; // same as app/api/orders/route.ts
  }, true);
  assert.equal(await prisma.orderCommission.count({ where: { userId: a.u } }), 1);
  assert.equal(await prisma.order.count({ where: { userId: a.u } }), 1);
});

test('a commission date edit across go-live is refused (409) in both directions; same-side edits still work', async () => {
  const a = await setup(); // go-live 2027-01-01
  const c = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 1000, payee: 'Example Payee', date: '2027-02-02' });
  await rejects(svc.updateCommission(a.u, c.id, { date: '2026-12-15' }), 409);
  assert.equal((await prisma.orderCommission.findUniqueOrThrow({ where: { id: c.id } })).date, '2027-02-02');
  await svc.updateCommission(a.u, c.id, { date: '2027-03-03' });
  assert.equal(await bal(a.u, 'exp_commissions'), 1000);
  const pre = await svc.createCommission(a.u, { orderId: a.order.id, amountCents: 500, payee: 'Example Payee', date: '2026-12-01' });
  await rejects(svc.updateCommission(a.u, pre.id, { date: '2027-01-05' }), 409);
  await svc.updateCommission(a.u, pre.id, { date: '2026-11-01' });
  assert.equal(await bal(a.u, 'exp_commissions'), 1000, 'pre-go-live commission never posts');
});
