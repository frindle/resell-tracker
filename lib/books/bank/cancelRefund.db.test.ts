// DB tests for the refund of a cancelled order's charge: auto-link gating, remaining room, the no-charge case, release on unmark,
// the pre-go-live posting. Real SQLite file, invented data only. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'cancelrefund-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const bank = await import('./service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
async function world(opts: { auto?: boolean; goLive?: string } = {}) {
  const user = (await prisma.user.create({ data: { name: `cr ${Math.random()}` } })).id;
  for (const [k, v] of [['accounting.enabled', 'true'], ['accounting.goLive', opts.goLive ?? '2027-01-01'], ['accounting.bankPosting', 'true'], ['accounting.autoMatch', opts.auto ? 'true' : 'false']]) await upsertSetting(user, k, v);
  const card = await prisma.creditCard.create({ data: { userId: user, name: 'Test Card', last4: '7316' } });
  const la = await prisma.ledgerAccount.create({ data: { userId: user, code: '2100', name: 'Card', type: 'liability', business: 'shared' } });
  const acct = await prisma.bankAccount.create({ data: { userId: user, provider: 'ofx', providerAccountId: `ofx:${user}`, name: 'Card', creditCardId: card.id, ledgerAccountId: la.id } });
  const order = (extra: Record<string, unknown> = {}) => prisma.order.create({ data: {
    userId: user, platform: 'Acme', orderNumber: `ACME-${n++}`, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 50, cardId: card.id, cancelled: true, ...extra,
  } });
  const row = (cents: number, day: string, description: string) => prisma.bankTransaction.create({ data: {
    userId: user, bankAccountId: acct.id, providerTxnId: `r${n++}`, source: 'ofx', postedDate: day, amountCents: cents, description, pending: false,
  } });
  const link = async (txnId: number, kind: string, refId: number, cents: number) => {
    await prisma.bankMatch.create({ data: { userId: user, txnId, kind, refId, amountCents: cents, matchedBy: 'user' } });
    await prisma.bankTransaction.update({ where: { id: txnId }, data: { matchStatus: 'matched' } });
  };
  const status = async (id: number) => (await prisma.bankTransaction.findUniqueOrThrow({ where: { id } })).matchStatus;
  const kinds = async (txnId: number) => (await prisma.bankMatch.findMany({ where: { txnId } })).map(l => l.kind);
  return { user, order, row, link, status, kinds };
}
const rejects = (p: Promise<unknown>, status: number, re?: RegExp) => assert.rejects(p, (e: Error & { status?: number }) => e.status === status && (!re || re.test(e.message)));

test('auto-link of a cancel refund follows autoMatch, even when another identical order is open', async () => {
  for (const auto of [false, true]) {
    const w = await world({ auto });
    const o = await w.order();
    await w.order({ cancelled: false }); // an identical, not cancelled order on the same card
    const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
    await w.link(charge.id, 'order_charge', o.id, 5000);
    const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
    await bank.runMatching(w.user);
    if (auto) {
      assert.equal(await w.status(credit.id), 'matched');
      assert.deepEqual(await w.kinds(credit.id), ['order_cancel_refund']);
    } else {
      assert.notEqual(await w.status(credit.id), 'matched');
      assert.deepEqual(await w.kinds(credit.id), []);
    }
  }
});

test('a hand link or accept cannot credit a cancelled order for more than was charged to it', async () => {
  const w = await world();
  const o = await w.order();
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const big = await w.row(6000, '2027-02-20', 'ACME STORE REFUND');
  await rejects(bank.applyMatchAction(w.user, big.id, { action: 'link', orderId: o.id }), 409, /more than what is left/);
  const a = await w.row(3000, '2027-02-20', 'ACME STORE REFUND'), b = await w.row(3000, '2027-02-21', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, a.id, { action: 'link', orderId: o.id });
  assert.deepEqual(await w.kinds(a.id), ['order_cancel_refund']);
  await rejects(bank.applyMatchAction(w.user, b.id, { action: 'link', orderId: o.id }), 409, /2000 cents/);
  assert.deepEqual(await w.kinds(b.id), []);
  const c = await w.row(2000, '2027-02-22', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, c.id, { action: 'link', orderId: o.id }); // exactly what is left
  assert.deepEqual(await w.kinds(c.id), ['order_cancel_refund']);
});

test('accepting a suggested cancel refund also checks the room left', async () => {
  const w = await world();
  const o = await w.order();
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.runMatching(w.user);
  assert.equal(await w.status(credit.id), 'suggested');
  const other = await w.row(1000, '2027-02-21', 'ZZZ UNRELATED');
  await w.link(other.id, 'order_cancel_refund', o.id, 1000); // credits arrived since the suggestion
  await rejects(bank.applyMatchAction(w.user, credit.id, { action: 'accept', orderId: o.id }), 409, /more than what is left/);
});

test('a cancelled order with no linked charge is not refused as a cancel refund (the old path)', async () => {
  const w = await world();
  const o = await w.order();
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id }).catch((e: Error) => assert.doesNotMatch(e.message, /no linked charge/));
  assert.ok(!(await w.kinds(credit.id)).includes('order_cancel_refund'));
});

test('unmarking a Darkbloom purchase releases its cost refund link and the reversal it posted', async () => {
  const w = await world();
  const o = await w.order({ blockedAddressPattern: 'fake street', ignoredByRule: true });
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'darkbloom_cost', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id });
  assert.deepEqual(await w.kinds(credit.id), ['darkbloom_cost_refund']);
  const posted = async () => (await prisma.journalEntry.findMany({ where: { userId: w.user, source: 'bank', reversedAt: null }, include: { lines: true } })).filter(e => e.sourceKey === `bank:${credit.id}`).length;
  assert.equal(await posted(), 1);
  await bank.reclassOrderLinks(w.user, o.id, 'personal');
  assert.deepEqual(await w.kinds(credit.id), []);
  assert.equal(await w.status(credit.id), 'unmatched');
  assert.equal(await posted(), 0);
});

test('the refund of a cancelled order from before go-live posts against opening equity like its charge', async () => {
  const w = await world({ goLive: '2027-02-10' });
  const o = await w.order({ orderDate: new Date('2027-02-01T20:00:00Z') });
  const charge = await w.row(-5000, '2027-02-12', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id });
  const es = await prisma.journalEntry.findMany({ where: { userId: w.user, source: 'bank', reversedAt: null }, include: { lines: { include: { account: true } } } });
  const opening = es.filter(e => e.sourceKey.endsWith(':opening'));
  assert.equal(opening.length, 2);
  const equity = opening.flatMap(e => e.lines).filter(l => l.account.code !== '2100').reduce((x, l) => x + l.amountCents, 0);
  assert.equal(equity, 0);
});
