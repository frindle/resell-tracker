// DB-level tests: a deposit equal to a stored group payment is matched to its orders and auto-accepted. Made-up data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'grouppay-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const svc = await import('./service.ts');
const gpay = await import('../../groupPayments.ts');
const { PrismaStore } = await import('../prismaStore.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let u = 0;
async function setup() {
  u = (await prisma.user.create({ data: { name: `grouppay ${Math.random()}` } })).id;
  for (const [k, v] of [['accounting.enabled', 'true'], ['accounting.goLive', '2027-01-01'], ['accounting.bankPosting', 'true']]) await upsertSetting(u, k, v);
  const la = await prisma.ledgerAccount.create({ data: { userId: u, code: '1010', name: 'Checking', type: 'asset', business: 'shared' } });
  const acct = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `ofx:${u}`, name: 'Checking', ledgerAccountId: la.id } });
  const buyer = await prisma.buyer.create({ data: { name: `Acme Buying ${u}` } });
  const row = (id: string, amountCents: number, postedDate: string, description: string) =>
    prisma.bankTransaction.create({ data: { userId: u, bankAccountId: acct.id, providerTxnId: id, source: 'ofx', postedDate, amountCents, description } });
  const order = async (num: string, sale: number, paidDay = '2027-03-01') => {
    const o = await prisma.order.create({ data: { userId: u, platform: 'Acme', orderNumber: num, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 10, salePrice: sale, bfmrStatus: 'paid', buyerId: buyer.id } });
    const s = new PrismaStore();
    await s.stampEvent(o.id, 'sold', paidDay);
    await s.stampEvent(o.id, 'paid', paidDay);
    return o;
  };
  return { buyer, row, order };
}
const links = (txnId: number) => prisma.bankMatch.findMany({ where: { txnId }, orderBy: { refId: 'asc' } });

test('stored payment: an exact deposit is auto-accepted to exactly its orders even with autoMatch off, with a name that is not a learned payee', async () => {
  const { buyer, row, order } = await setup();
  const os = [await order('G-1', 120.5), await order('G-2', 80.25), await order('G-3', 100.1), await order('G-4', 99.99)];
  await order('G-5', 80.25); // same amount as G-2, not in the payment: a guess could pick it
  await gpay.recordGroupPayment(u, 'cardcenter', 'P1-20270301', 400.84, '2027-03-01', new Map(os.map((o, i) => [o.id, [120.5, 80.25, 100.1, 99.99][i]])));
  const p = await prisma.groupPayment.findFirstOrThrow({ where: { userId: u }, include: { orders: true } });
  assert.deepEqual([p.buyerId, p.amountCents, p.paidDate, p.orders.length], [buyer.id, 40084, '2027-03-01', 4]);
  const d = await row('g1', 40084, '2027-03-03', `ACH: ${buyer.name}`);
  await svc.runMatching(u); // autoMatch is off: the group's own payment links anyway
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: d.id } })).matchStatus, 'matched');
  const l = await links(d.id);
  assert.deepEqual(l.map(x => [x.kind, x.refId, x.amountCents, x.matchedBy]), os.map((o, i) => ['payout', o.id, [12050, 8025, 10010, 9999][i], 'auto:deposit']));
});

test('stored payment: refreshing replaces the order list; a payment with a fee links the batch total and leaves the shortfall to classify', async () => {
  const { buyer, row, order } = await setup();
  const a = await order('F-1', 100), b = await order('F-2', 50);
  await gpay.recordGroupPayment(u, 'cardcenter', 'P2-20270301', 100, '2027-03-01', new Map([[a.id, 100]]));
  await gpay.recordGroupPayment(u, 'cardcenter', 'P2-20270301', 145, '2027-03-01', new Map([[a.id, 95], [b.id, 50]]));
  assert.equal(await prisma.groupPayment.count({ where: { userId: u } }), 1);
  assert.equal(await prisma.groupPaymentOrder.count({ where: { payment: { userId: u } } }), 2);
  const d = await row('f1', 14500, '2027-03-02', `ACH: ${buyer.name}`);
  await upsertSetting(u, 'accounting.autoMatch', 'true');
  await svc.runMatching(u);
  const l = await links(d.id);
  assert.equal(l.reduce((x, y) => x + y.amountCents, 0), 14500);
  assert.ok(l.every(x => x.matchedBy === 'auto:deposit'));
  assert.ok(l.some(x => x.note === 'short=500'));
});

test('a deposit outside the 7 days is not matched to the payment, nor guessed onto its orders by amount', async () => {
  const { buyer, row, order } = await setup();
  const a = await order('N-1', 70), b = await order('N-2', 30);
  await gpay.recordGroupPayment(u, 'cardcenter', 'P3-20270301', 100, '2027-03-01', new Map([[a.id, 70], [b.id, 30]]));
  const d = await row('n1', 10000, '2027-03-12', `ACH: ${buyer.name}`);
  await svc.runMatching(u);
  const t = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: d.id } });
  // the orders belong to that payment: a same-day batch guess would put this deposit on them (it was one before)
  assert.equal(t.matchStatus, 'unmatched');
  assert.equal(t.suggestion, null);
});

test('bfmr: reservations paid the same day make one batch; a deposit of the amount_paid total is auto-accepted and records the fee', async () => {
  const { buyer, row, order } = await setup();
  const o1 = await order('B-1', 100), o2 = await order('B-2', 100), o3 = await order('B-3', 100);
  const rsv = (n: string, orderId: number, paid: number, payout: number, date: string) => prisma.bfmrReservation.create({
    data: {
      userId: u, lineKey: `${n}-${u}`, status: 'paid', qty: 1, totalPayout: payout, datePaid: new Date(`${date}T15:00:00Z`),
      raw: JSON.stringify({ amount_paid: String(paid), date_paid: `${date} 15:00:00` }),
      orderLinks: { create: { orderId, quantity: 1, value: payout } },
    },
  });
  await rsv('r1', o1.id, 96.1, 100, '2027-03-01'); await rsv('r2', o2.id, 100, 100, '2027-03-01'); await rsv('r3', o3.id, 96.1, 100, '2027-03-01');
  await upsertSetting(u, 'accounting.autoMatch', 'true');
  const d = await row('b1', 29220, '2027-03-02', `ACH: ${buyer.name}`);
  await svc.runMatching(u);
  const l = await links(d.id);
  assert.deepEqual(l.filter(x => x.kind === 'payout').map(x => [x.refId, x.amountCents, x.matchedBy, x.note]), [[o1.id, 9610, 'auto:deposit', 'short=390'], [o2.id, 10000, 'auto:deposit', null], [o3.id, 9610, 'auto:deposit', 'short=390']]);
});

test('bg: a stored payment total is kept once, and a deposit of it is linked to the one exact subset of BG-paid orders', async () => {
  const { buyer, row, order } = await setup();
  const mk = async (n: string, sale: number, paid: number | null) => {
    const o = await order(n, sale);
    return prisma.order.update({ where: { id: o.id }, data: { bgPaidAmount: paid } });
  };
  const a = await mk('P-1', 500, 500), b = await mk('P-2', 400, 400), c = await mk('P-3', 310.1, 310.1), x = await mk('P-4', 310.1, null);
  await gpay.recordGroupPaymentTotal(u, 'bg', 'PAY-1', 1210.1, '2027-03-01', buyer.id);
  await gpay.recordGroupPaymentTotal(u, 'bg', 'PAY-1', 1210.1, '2027-03-01', buyer.id);
  assert.equal(await prisma.groupPayment.count({ where: { userId: u } }), 1);
  const d = await row('p1', 121010, '2027-03-03', `ACH: ${buyer.name}`);
  await svc.runMatching(u); // autoMatch off: the group reported this payment, so its one exact answer links
  const l = await links(d.id);
  assert.deepEqual(l.map(m => [m.kind, m.refId, m.matchedBy]), [a, b, c].map(o => ['payout', o.id, 'auto:deposit']));
  assert.ok(x.id > 0);
});

test('a payment saved as a total after it was saved with orders keeps no order rows', async () => {
  const { buyer, order } = await setup();
  const a = await order('T-1', 350);
  await gpay.recordGroupPayment(u, 'bg', 'PAY-T', 1168.05, '2027-03-01', new Map([[a.id, 3504.15]]));
  assert.equal(await prisma.groupPaymentOrder.count({ where: { payment: { userId: u, externalRef: 'PAY-T' } } }), 1);
  await gpay.recordGroupPaymentTotal(u, 'bg', 'PAY-T', 1168.05, '2027-03-01', buyer.id);
  assert.equal(await prisma.groupPaymentOrder.count({ where: { payment: { userId: u, externalRef: 'PAY-T' } } }), 0);
  assert.equal(await prisma.groupPayment.count({ where: { userId: u, externalRef: 'PAY-T' } }), 1);
});

test('stored payment with a fee line: A +160 and the earlier order -2 link to the deposit, clearing the earlier order back to its net', async () => {
  const { buyer, row, order } = await setup();
  const a = await order('C-1', 160, '2027-03-01');
  const x = await order('C-2', 39.5, '2027-02-01');
  const earlier = await row('c0', 3950, '2027-02-02', `ACH: ${buyer.name}`);
  await prisma.bankMatch.create({ data: { userId: u, txnId: earlier.id, kind: 'payout', refId: x.id, amountCents: 3950, matchedBy: 'user' } });
  await prisma.bankTransaction.update({ where: { id: earlier.id }, data: { matchStatus: 'matched' } });
  await prisma.order.update({ where: { id: x.id }, data: { salePrice: 37.5 } }); // CC's net after the fee
  await gpay.recordGroupPayment(u, 'cardcenter', 'P5-20270301', 158, '2027-03-01', new Map([[a.id, 160], [x.id, -2]]));
  const d = await row('c1', 15800, '2027-02-28', `ACH: ${buyer.name}`); // posted a day before the stored day
  await svc.runMatching(u);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: d.id } })).matchStatus, 'matched');
  const l = await links(d.id);
  assert.deepEqual(l.map(m => [m.kind, m.refId, m.amountCents, m.note, m.matchedBy]), [['payout', a.id, 16000, null, 'auto:deposit'], ['payout', x.id, -200, null, 'auto:deposit']]);
  const { all } = await (await import('./payoutOrders.ts')).loadPayoutOrders(u);
  assert.deepEqual(all.filter(o => [a.id, x.id].includes(o.orderId)).map(o => o.openCents), [0, 0]);
});

test('bg receipts: a deposit of two receipts paid out the same day plus 5 cents each is auto-accepted; the bonus posts to Other income; undo removes it', async () => {
  const { row } = await setup();
  const bg = await prisma.buyer.create({ data: { name: `BuyingGroup ${u}` } });
  const desc = 'ACH: FAKEBG PAYOUT 7781';
  const { payeeToken } = await import('../match.ts');
  await prisma.payeeAlias.create({ data: { userId: u, buyerId: bg.id, token: payeeToken(desc) } });
  const mk = async (num: string, sale: number, payoutDay: string | null) => {
    const o = await prisma.order.create({ data: { userId: u, platform: 'Acme', orderNumber: num, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 10, salePrice: sale, bgPaidAmount: sale, buyerId: bg.id, bgPayoutDay: payoutDay } });
    const s = new PrismaStore();
    await s.stampEvent(o.id, 'sold', '2027-02-20');
    await s.stampEvent(o.id, 'paid', '2027-02-20');
    return o;
  };
  const a = await mk('B-1', 352, '2027-03-02'), b = await mk('B-2', 858, '2027-03-02');
  await mk('B-3', 458, '2027-02-01'); // paid out long before: not a candidate
  const d = await row('b1', 121010, '2027-03-03', desc);
  await svc.runMatching(u); // autoMatch off: a unique, certain set links anyway
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: d.id } })).matchStatus, 'matched');
  const l = await links(d.id);
  assert.deepEqual(l.map(x => [x.kind, x.refId, x.amountCents, x.matchedBy].join()).sort(), [`payout,${a.id},35200,auto:deposit`, `payout,${b.id},85800,auto:deposit`, `payout_bonus,${a.id},10,auto:deposit`].sort());
  await (await import('../service.ts')).runReconcile(u, new Date('2027-03-20T20:00:00Z'));
  const entries = await prisma.journalEntry.findMany({ where: { userId: u, sourceKey: { startsWith: 'bank:' }, reversedAt: null, source: 'bank' }, include: { lines: { include: { account: true } } } });
  const lines = entries.flatMap(e => e.lines);
  assert.equal(lines.reduce((x, y) => x + y.amountCents, 0), 0);
  assert.deepEqual(lines.filter(x => x.account.systemKey === 'other_income').map(x => x.amountCents), [-10]);
  await svc.applyMatchAction(u, d.id, { action: 'reset' });
  assert.equal(await prisma.bankMatch.count({ where: { txnId: d.id } }), 0);
});

test('bg payment with orders: a deposit equal to the payment links its orders with the 5 cents per receipt as a bonus, auto-accepted', async () => {
  const { row } = await setup();
  const bg = await prisma.buyer.create({ data: { name: `BuyingGroup ${u}` } });
  const mk = async (num: string, sale: number) => {
    const o = await prisma.order.create({ data: { userId: u, platform: 'Acme', orderNumber: num, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 10, salePrice: sale, bgPaidAmount: sale, buyerId: bg.id, bgPayoutDay: '2027-03-02' } });
    const s = new PrismaStore();
    await s.stampEvent(o.id, 'sold', '2027-02-20');
    await s.stampEvent(o.id, 'paid', '2027-02-20');
    return o;
  };
  const a = await mk('L-1', 352), b = await mk('L-2', 858);
  const other = await mk('L-3', 1210.1); // same total as the deposit, not in the payment: a guess could pick it
  // two receipts, each $0.05 over its order (the tracking reward): 352.05 + 858.05
  await gpay.recordGroupPayment(u, 'bg', 'FAKEPAY-1', 1210.1, '2027-03-02', new Map([[a.id, 352.05], [b.id, 858.05]]));
  const desc = 'ACH: FAKEBG PAYOUT 7781';
  const { payeeToken } = await import('../match.ts');
  await prisma.payeeAlias.create({ data: { userId: u, buyerId: bg.id, token: payeeToken(desc) } });
  const d = await row('l1', 121010, '2027-03-03', desc);
  await svc.runMatching(u);
  assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: d.id } })).matchStatus, 'matched');
  const l = await links(d.id);
  assert.deepEqual(l.map(x => [x.kind, x.refId, x.amountCents, x.matchedBy].join()).sort(), [`payout,${a.id},35200,auto:deposit`, `payout,${b.id},85800,auto:deposit`, `payout_bonus,${a.id},10,auto:deposit`].sort());
  assert.equal(await prisma.bankMatch.count({ where: { txnId: d.id, refId: other.id } }), 0);
});

test('bfmr stored days: a deposit equal to one day links to exactly that day orders; a day with an unlinked reservation is total only', async () => {
  const { buyer, row, order } = await setup();
  const { recordBfmrPaymentGroups } = await import('../../bfmrPaymentGroups.ts');
  const day = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const rsv = (n: string, orderId: number | null, payout: number, date: string) => prisma.bfmrReservation.create({
    data: {
      userId: u, lineKey: `${n}-${u}`, status: 'paid', qty: 1, totalPayout: payout, datePaid: new Date(`${date}T15:00:00Z`),
      raw: JSON.stringify({ amount_paid: String(payout), date_paid: `${date} 15:00:00` }),
      ...(orderId != null ? { orderLinks: { create: { orderId, quantity: 1, value: payout } } } : {}),
    },
  });
  const d1 = day(10), d2 = day(20);
  const a = await order('D-1', 100.1, d1), b = await order('D-2', 50.2, d1), c = await order('D-3', 150.3, d1), same = await order('D-4', 100.1, d2);
  const e = await order('D-5', 70, d2);
  await rsv('x1', a.id, 100.1, d1); await rsv('x2', b.id, 50.2, d1);
  await rsv('y1', same.id, 100.1, d2); await rsv('y2', e.id, 70, d2); await rsv('y3', null, 30, d2);
  await rsv('z1', c.id, 150.3, day(30));
  await recordBfmrPaymentGroups(u); await recordBfmrPaymentGroups(u); // idempotent
  const rows = await prisma.groupPayment.findMany({ where: { userId: u, group: 'bfmr' }, include: { orders: true }, orderBy: { paidDate: 'asc' } });
  assert.deepEqual(rows.map(r => [r.externalRef, r.amountCents, r.orders.length]), [[`bfmr-${day(30)}`, 15030, 1], [`bfmr-${d2}`, 20010, 0], [`bfmr-${d1}`, 15030, 2]]);
  const dd = new Date(Date.parse(`${d1}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const dep = await row('d1', 15030, dd, `ACH: ${buyer.name}`);
  await svc.runMatching(u);
  const l = await links(dep.id);
  assert.deepEqual(l.map(x => [x.kind, x.refId, x.amountCents]).sort(), [['payout', a.id, 10010], ['payout', b.id, 5020]].sort());
});
