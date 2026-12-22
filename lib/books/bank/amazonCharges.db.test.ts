// DB-level test of the Amazon Your Payments auto-link, against a real SQLite file (migrations applied). Invented data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'amzpay-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, getSetting } = await import('../../db.ts');
const svc = await import('./service.ts');
const { recordPaymentsPage, PAYMENTS_MISS_SETTING, PAYMENTS_STATUS_SETTING } = await import('../../amazonPaymentsCapture.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('split charges link to their order; ambiguous, late and manual rows are left alone; re-runs change nothing', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:a1', name: 'Card', last4: '1111' } });
  const mk = (n: string) => prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: n, orderDate: new Date('2026-11-18T20:00:00Z'), cost: 100 } });
  const o1 = await mk('111-0000000-0000001'), o2 = await mk('111-0000000-0000002'), o3 = await mk('111-0000000-0000003');
  const row = (id: string, cents: number, posted: string, description = 'AMAZON MKTPLACE PMTS') =>
    prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate: posted, amountCents: cents, description } });
  const a = await row('a', -4000, '2026-11-21'), b = await row('b', -2550, '2026-11-22');
  const twin1 = await row('t1', -1000, '2026-11-22');   // two orders, same amount, one bank row: ambiguous
  const late = await row('late', -777, '2026-11-26');   // 6 days after the charge
  const manual = await row('man', -500, '2026-11-22');  // already linked by hand to another order
  await prisma.bankMatch.create({ data: { userId, txnId: manual.id, kind: 'order_charge', refId: o3.id, amountCents: 500, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: manual.id }, data: { matchStatus: 'matched' } });
  const again = await row('again', -500, '2026-11-23');  // same card and amount as o3's charge, whose row is the manual one
  const other = await row('wm', -1234, '2026-11-22', 'WALMART.COM 8009256278');  // another merchant, same card, amount and days
  const c =(orderNumber: string, chargedAt: string, amountCents: number, cardLast4 = '1111') => ({ userId, orderNumber, chargedAt, amountCents, cardLast4, status: 'charged' });
  await prisma.amazonCharge.createMany({ data: [
    c('111-0000000-0000001', '2026-11-20', 4000), c('111-0000000-0000001', '2026-11-21', 2550),
    c('111-0000000-0000001', '2026-11-21', 1000), c('111-0000000-0000002', '2026-11-21', 1000),
    c('111-0000000-0000002', '2026-11-20', 777), c('111-0000000-0000003', '2026-11-21', 500),
    c('111-0000000-0000002', '2026-11-21', 1234),
  ] });

  await svc.runMatching(userId);
  const links = await prisma.bankMatch.findMany({ where: { userId }, orderBy: { txnId: 'asc' } });
  const byTxn = new Map(links.map(l => [l.txnId, l]));
  assert.deepEqual([byTxn.get(a.id)?.kind, byTxn.get(a.id)?.refId, byTxn.get(a.id)?.matchedBy], ['order_charge', o1.id, 'auto:amazon_payment']);
  assert.equal(byTxn.get(a.id)?.amountCents, 4000);
  assert.deepEqual([byTxn.get(b.id)?.kind, byTxn.get(b.id)?.refId], ['order_charge', o1.id]);
  assert.equal(byTxn.has(twin1.id), false);
  assert.equal(byTxn.has(late.id), false);
  assert.deepEqual([byTxn.get(manual.id)?.refId, byTxn.get(manual.id)?.matchedBy], [o3.id, 'user']);
  assert.equal(byTxn.has(again.id), false);  // o3's one charge is used up by the manual link
  assert.equal(byTxn.has(other.id), false);
  assert.equal(links.length, 3);
  void o2;

  const before = links.length;
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId } }), before);
});

test('a same-amount digital (D01) charge on the same card keeps a tracked order charge from auto-linking', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-d01' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:d1', name: 'Card', last4: '1111' } });
  await prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: '111-0000000-0000009', orderDate: new Date('2026-11-18T20:00:00Z'), cost: 25 } });
  const row = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: 'd1', source: 'ofx', postedDate: '2026-11-21', amountCents: -2500, description: 'AMAZON MKTPLACE PMTS' } });
  const c = (orderNumber: string) => ({ userId, orderNumber, chargedAt: '2026-11-20', amountCents: 2500, cardLast4: '1111', status: 'charged' });
  await prisma.amazonCharge.create({ data: c('111-0000000-0000009') });
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId, txnId: row.id } }), 1); // alone: linked
  await prisma.bankMatch.deleteMany({ where: { userId } });
  await prisma.bankTransaction.update({ where: { id: row.id }, data: { matchStatus: 'unmatched' } });
  await prisma.amazonCharge.create({ data: c('D01-0000000-0000001') }); // digital order, not a tracked order
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId, txnId: row.id, matchedBy: 'auto:amazon_payment' } }), 0); // two charges fit: ambiguous
});

// An Amazon order paid in full by a hand link, a spare stored charge of another amount on it, an open order, and a bank row
// that fits only the spare charge. Returns how many links that row got.
async function spareChargeLinks(name: string, orderHasCard: boolean): Promise<number> {
  const userId = (await prisma.user.create({ data: { name } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Fake card', last4: '1111' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `ofx:${name}`, name: 'Card', last4: '1111', creditCardId: card.id } });
  const mk = (n: string, cost: number) => prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: n, orderDate: new Date('2026-11-18T20:00:00Z'), cost, cardId: orderHasCard ? card.id : null } });
  const paid = await mk('111-0000000-0000021', 25);
  await mk('111-0000000-0000022', 50); // open, so the pass has an order to link
  let k = 0;
  const row = (cents: number) => prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `${name}${++k}`, source: 'ofx', postedDate: '2026-11-21', amountCents: cents, description: 'AMAZON MKTPLACE PMTS' } });
  const hand = await row(-2500);
  await prisma.bankMatch.create({ data: { userId, txnId: hand.id, kind: 'order_charge', refId: paid.id, amountCents: 2500, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: hand.id }, data: { matchStatus: 'matched' } });
  const spare = await row(-1000);
  const c = (orderNumber: string, amountCents: number) => ({ userId, orderNumber, chargedAt: '2026-11-20', amountCents, cardLast4: '1111', status: 'charged' });
  await prisma.amazonCharge.createMany({ data: [c('111-0000000-0000021', 2500), c('111-0000000-0000021', 1000), c('111-0000000-0000022', 5000)] });
  await svc.runMatching(userId);
  return prisma.bankMatch.count({ where: { userId, txnId: spare.id } });
}

test('an order paid in full gets no second link from a spare stored charge', async () => {
  assert.equal(await spareChargeLinks('amzpay-covered', true), 0);
});

test('an order with no card that is paid in full counts as covered: a spare charge does not link to it', async () => {
  assert.equal(await spareChargeLinks('amzpay-covered-nocard', false), 0);
});

test('a charge used up by a covered order is not spare: it neither takes the row nor blocks the open order on the same card', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-usedup' } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Fake card', last4: '1111' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:amzpay-usedup', name: 'Card', last4: '1111', creditCardId: card.id } });
  const mk = (n: string, cost: number) => prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: n, orderDate: new Date('2026-11-18T20:00:00Z'), cost, cardId: card.id } });
  const covered = await mk('111-0000000-0000041', 25);
  const open = await mk('111-0000000-0000042', 40); // shipped in two charges, 25 + 15
  let k = 0;
  const row = (cents: number) => prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `usedup${++k}`, source: 'ofx', postedDate: '2026-11-21', amountCents: cents, description: 'AMAZON MKTPLACE PMTS' } });
  const hand = await row(-2500);
  await prisma.bankMatch.create({ data: { userId, txnId: hand.id, kind: 'order_charge', refId: covered.id, amountCents: 2500, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: hand.id }, data: { matchStatus: 'matched' } });
  const next = await row(-2500);
  const c = (orderNumber: string, amountCents: number) => ({ userId, orderNumber, chargedAt: '2026-11-20', amountCents, cardLast4: '1111', status: 'charged' });
  await prisma.amazonCharge.createMany({ data: [c('111-0000000-0000041', 2500), c('111-0000000-0000042', 2500), c('111-0000000-0000042', 1500)] });
  await svc.runMatching(userId);
  // The covered order's 2500 is used up by the hand link, so only the open order's 2500 fits the new row. Counted as spare,
  // the used one would make the row fit two charges and nothing would link.
  const links = await prisma.bankMatch.findMany({ where: { userId, txnId: next.id }, select: { refId: true, matchedBy: true } });
  assert.deepEqual(links, [{ refId: open.id, matchedBy: 'auto:amazon_payment' }]);
  assert.equal(await prisma.bankMatch.count({ where: { userId, refId: covered.id, kind: 'order_charge' } }), 1); // only the hand link
});

test('a pasted page reports unsigned and unread-card rows, with rows stored and with none', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-capture' } })).id;
  const now = new Date('2026-12-01T12:00:00Z');
  const good = 'November 20, 2026\nVisa ending in 1111\n-$40.00\nOrder #111-0000000-0000031\n';
  const unsigned = 'November 21, 2026\nVisa ending in 1111\n$9.00\nOrder #111-0000000-0000032\n';
  const unread = 'November 22, 2026\nMastercard 2222\n-$25.00\nOrder #111-0000000-0000033\n';
  assert.deepEqual(await recordPaymentsPage(userId, good + unsigned + unread, now), { rows: 1, added: 1, skipped: 0, unsigned: 1, unreadCard: 1, reason: null });
  assert.equal(await getSetting(userId, PAYMENTS_MISS_SETTING), null, 'a page with rows is not kept');
  assert.deepEqual(await recordPaymentsPage(userId, unsigned + unread, now), { rows: 0, added: 0, skipped: 0, unsigned: 1, unreadCard: 1, reason: 'no-rows' });
  assert.equal((await getSetting(userId, PAYMENTS_MISS_SETTING))?.value, unsigned + unread, 'a page with no rows is kept for the parser fix');
  assert.deepEqual(JSON.parse((await getSetting(userId, PAYMENTS_STATUS_SETTING))!.value), { at: now.toISOString(), reason: 'no-rows', rows: 0, skipped: 0, unsigned: 1, unreadCard: 1 });
});

test('a misread layout passes reason layout and skipped through the capture, with unsigned 0', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-layout' } })).id;
  const now = new Date('2026-12-01T12:00:00Z');
  const r = await recordPaymentsPage(userId, 'November 20, 2026\n$40.00\nVisa ending in 1111\nOrder #111-0000000-0000051\n', now);
  assert.deepEqual([r.rows, r.added, r.unsigned, r.reason], [0, 0, 0, 'layout']);
  assert.ok(r.skipped >= 1);
});

test('an order with a card linked in full by hand: a spare same-amount charge gives an open bank row no auto link', async () => {
  const userId = (await prisma.user.create({ data: { name: 'amzpay-open-filter' } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Fake card', last4: '4242' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:amzpay-open-filter', name: 'Card', last4: '4242', creditCardId: card.id } });
  const mk = (n: string, cost: number) => prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: n, orderDate: new Date('2026-11-18T20:00:00Z'), cost, cardId: card.id } });
  const paid = await mk('111-0000000-0000061', 25);
  await mk('111-0000000-0000062', 99); // open, so the pass runs
  let k = 0;
  const row = (cents: number) => prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `of${++k}`, source: 'ofx', postedDate: '2026-11-21', amountCents: cents, description: 'AMAZON MKTPLACE PMTS' } });
  const hand = await row(-2500);
  await prisma.bankMatch.create({ data: { userId, txnId: hand.id, kind: 'order_charge', refId: paid.id, amountCents: 2500, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: hand.id }, data: { matchStatus: 'matched' } });
  const open = await row(-2500);
  const c = (chargedAt: string) => ({ userId, orderNumber: '111-0000000-0000061', chargedAt, amountCents: 2500, cardLast4: '4242', status: 'charged' });
  await prisma.amazonCharge.createMany({ data: [c('2026-11-20'), c('2026-11-21')] });
  await svc.runMatching(userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId, txnId: open.id } }), 0);
});
