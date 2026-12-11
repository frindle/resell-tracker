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

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const NOW = new Date('2027-03-20T20:00:00Z');
async function setup() {
  const u = (await prisma.user.create({ data: { name: `commission ${Math.random()}` } })).id;
  for (const [k, v] of [['accounting.enabled', 'true'], ['accounting.goLive', '2027-01-01'], ['accounting.bankPosting', 'true']]) await upsertSetting(u, k, v);
  const la = await prisma.ledgerAccount.create({ data: { userId: u, code: '1010', name: 'Checking', type: 'asset', business: 'resell' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `ofx:${u}`, name: 'Checking', ledgerAccountId: la.id } });
  const order = await prisma.order.create({ data: { userId: u, platform: 'Acme', orderNumber: `MADEUP-${u}`, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 100, salePrice: 130 } });
  const row = (id: string, amountCents: number) => prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate: '2027-02-10', amountCents, description: 'ZELLE PAYMENT TO EXAMPLE' } });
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
