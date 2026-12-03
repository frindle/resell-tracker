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
const { reconcileGrid, lockGate } = await import('./posting.ts');
const { loadCancelledCharges } = await import('./cancelRefundLoad.ts');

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
  // A second feed account on the same card, and a statement balance of 0 at a month end (so a month ties when nothing is owed).
  const acct2 = () => prisma.bankAccount.create({ data: { userId: user, provider: 'ofx', providerAccountId: `ofx2:${user}`, name: 'Card 2', creditCardId: card.id, ledgerAccountId: la.id } });
  const zeroAt = (accountId: number, date: string, balanceCents = 0) => prisma.statementBalance.upsert({ where: { bankAccountId_date_source: { bankAccountId: accountId, date, source: 'test' } }, create: { bankAccountId: accountId, date, balanceCents, source: 'test' }, update: { balanceCents } });
  const rowOn = (accountId: number, cents: number, day: string, description: string) => prisma.bankTransaction.create({ data: {
    userId: user, bankAccountId: accountId, providerTxnId: `r${n++}`, source: 'ofx', postedDate: day, amountCents: cents, description, pending: false,
  } });
  return { user, order, row, rowOn, acct, acct2, zeroAt, link, status, kinds };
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

test('a cancelled order with no linked charge links its credit the old way (as a return refund), not as a cancel refund', async () => {
  const w = await world();
  const o = await w.order();
  await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id }); // must succeed
  assert.deepEqual(await w.kinds(credit.id), ['order_refund']);
  assert.equal(await w.status(credit.id), 'matched');
});

test('the reconcile grid counts a cancelled order\'s refund: no refund_due / refund_overdue, the month is not blocked', async () => {
  const w = await world();
  const o = await w.order();
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  await w.zeroAt(w.acct.id, '2027-03-31', -5000); // the statement still owes the charge (a cancelled order's charge posts nothing to the books)
  const items = async () => (await reconcileGrid(w.user, '2027-03', '2027-01-01')).flatMap(r => r.items.map(i => i.kind));
  assert.deepEqual(await items(), ['refund_overdue']); // control: unrefunded, past the wait
  assert.equal((await lockGate(w.user, '2027-03', '2027-01-01')).ok, false);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await w.link(credit.id, 'order_cancel_refund', o.id, 5000);
  await w.zeroAt(w.acct.id, '2027-03-31'); // the refund cleared it
  assert.deepEqual(await items(), []);
  assert.equal((await lockGate(w.user, '2027-03', '2027-01-01')).ok, true);
});

test('the grid counts a refund on another feed account of the same card, like the matcher does', async () => {
  const w = await world();
  const a2 = await w.acct2();
  const o = await w.order();
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const credit = await w.rowOn(a2.id, 5000, '2027-02-20', 'ACME STORE REFUND');
  await w.link(credit.id, 'order_cancel_refund', o.id, 5000);
  await w.zeroAt(w.acct.id, '2027-03-31'); await w.zeroAt(a2.id, '2027-03-31');
  const grid = await reconcileGrid(w.user, '2027-03', '2027-01-01');
  assert.deepEqual(grid.flatMap(r => r.items.map(i => i.kind)), []);
  assert.equal((await lockGate(w.user, '2027-03', '2027-01-01')).ok, true);
});

test('a credit linked before this change as a return refund (order_refund) counts as the cancelled order\'s refund', async () => {
  const w = await world();
  const o = await w.order();
  const ret = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await w.link(credit.id, 'order_refund', ret.id, 5000);
  await w.zeroAt(w.acct.id, '2027-03-31');
  assert.deepEqual((await reconcileGrid(w.user, '2027-03', '2027-01-01')).flatMap(r => r.items.map(i => i.kind)), []);
  assert.equal((await loadCancelledCharges(w.user)).find(c => c.orderId === o.id)?.refundedCents, 5000); // so the Shortfalls list drops it too
});

test('accepting a stale cancel-refund suggestion is refused, and the kind follows the order now', async () => {
  const w = await world();
  const o = await w.order();
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'order_charge', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.runMatching(w.user);
  assert.equal(await w.status(credit.id), 'suggested');
  await prisma.order.update({ where: { id: o.id }, data: { cancelled: false } }); // the cancel was undone since
  await rejects(bank.applyMatchAction(w.user, credit.id, { action: 'accept', orderId: o.id }), 409, /stale/);
  assert.deepEqual(await w.kinds(credit.id), []);
  assert.equal(await w.status(credit.id), 'suggested');
  // Marked a Darkbloom purchase since: the refund takes the Darkbloom kind (it posts the reversal), not the stored one.
  await prisma.order.update({ where: { id: o.id }, data: { cancelled: true } });
  await prisma.bankMatch.updateMany({ where: { txnId: charge.id }, data: { kind: 'darkbloom_cost' } });
  await bank.applyMatchAction(w.user, credit.id, { action: 'accept', orderId: o.id });
  assert.deepEqual(await w.kinds(credit.id), ['darkbloom_cost_refund']);
});

test('undoing the charge of a cancelled order is refused while its refund is linked; undo the refund first (Darkbloom reversal and opening entry stay intact)', async () => {
  const live = async (userId: number, txnId: number) => (await prisma.journalEntry.findMany({ where: { userId, source: 'bank', reversedAt: null } })).filter(e => e.sourceKey.startsWith(`bank:${txnId}`)).length;
  // Darkbloom cost: the refund posts a one-sided reversal.
  const d = await world();
  const od = await d.order({ blockedAddressPattern: 'fake street', ignoredByRule: true });
  const dcharge = await d.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await d.link(dcharge.id, 'darkbloom_cost', od.id, 5000);
  const dcredit = await d.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(d.user, dcredit.id, { action: 'link', orderId: od.id });
  assert.equal(await live(d.user, dcredit.id), 1);
  await rejects(bank.applyMatchAction(d.user, dcharge.id, { action: 'reset' }), 409, /undo the refund first/);
  assert.deepEqual(await d.kinds(dcharge.id), ['darkbloom_cost']);
  assert.equal(await live(d.user, dcredit.id), 1);
  await bank.applyMatchAction(d.user, dcredit.id, { action: 'reset' });
  assert.equal(await live(d.user, dcredit.id), 0);
  await bank.applyMatchAction(d.user, dcharge.id, { action: 'reset' });
  assert.deepEqual(await d.kinds(dcharge.id), []);
  // Before go-live: the refund posts the :opening pair.
  const p = await world({ goLive: '2027-02-10' });
  const op = await p.order();
  const pcharge = await p.row(-5000, '2027-02-12', 'ACME STORE PURCHASE');
  await p.link(pcharge.id, 'order_charge', op.id, 5000);
  const pcredit = await p.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(p.user, pcredit.id, { action: 'link', orderId: op.id });
  assert.equal(await live(p.user, pcredit.id), 1);
  await rejects(bank.applyMatchAction(p.user, pcharge.id, { action: 'reset' }), 409, /undo the refund first/);
  assert.deepEqual(await p.kinds(pcharge.id), ['order_charge']);
  assert.equal(await live(p.user, pcredit.id), 1);
  await bank.applyMatchAction(p.user, pcredit.id, { action: 'reset' });
  assert.equal(await live(p.user, pcredit.id), 0);
  await bank.applyMatchAction(p.user, pcharge.id, { action: 'reset' });
  assert.deepEqual(await p.kinds(pcharge.id), []);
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

test('the room for a cancel refund counts an order_refund already linked to the order\'s return', async () => {
  for (const [charge, legacy, tooBig, fits] of [[2500, 2500, 2500, null], [5000, 2500, 3000, 2500]] as const) {
    const w = await world();
    const o = await w.order();
    const ret = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 25, refundedAt: new Date('2027-02-08T20:00:00Z') } });
    const c = await w.row(-charge, '2027-02-03', 'ACME STORE PURCHASE');
    await w.link(c.id, 'order_charge', o.id, charge);
    const old = await w.row(legacy, '2027-02-15', 'ACME STORE REFUND');
    await w.link(old.id, 'order_refund', ret.id, legacy);
    const big = await w.row(tooBig, '2027-02-20', 'ACME STORE REFUND');
    await rejects(bank.applyMatchAction(w.user, big.id, { action: 'link', orderId: o.id }), 409, /more than what is left/);
    assert.deepEqual(await w.kinds(big.id), []);
    if (fits != null) {
      const ok = await w.row(fits, '2027-02-21', 'ACME STORE REFUND');
      await bank.applyMatchAction(w.user, ok.id, { action: 'link', orderId: o.id });
      assert.deepEqual(await w.kinds(ok.id), ['order_cancel_refund']);
    }
  }
});

test('a return of a cancelled order cannot be refunded again on top of its cancel refund (accept and link with returnId)', async () => {
  const w = await world();
  const o = await w.order();
  const ret = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-14T20:00:00Z') } });
  const c = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(c.id, 'order_charge', o.id, 5000);
  const first = await w.row(5000, '2027-02-15', 'ACME STORE REFUND');
  await w.link(first.id, 'order_cancel_refund', o.id, 5000);
  const second = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.runMatching(w.user);
  assert.notEqual(await w.status(second.id), 'suggested'); // the matcher no longer offers the used-up return
  await rejects(bank.applyMatchAction(w.user, second.id, { action: 'link', orderId: o.id, returnId: ret.id }), 409, /more than what is left/);
  await prisma.bankTransaction.update({ where: { id: second.id }, data: { matchStatus: 'suggested', suggestion: JSON.stringify({ kind: 'refund', returns: [{ returnId: ret.id, orderId: o.id, partial: false }] }) } });
  await rejects(bank.applyMatchAction(w.user, second.id, { action: 'accept', returnId: ret.id }), 409, /more than what is left/);
  assert.deepEqual(await w.kinds(second.id), []);
});

test('one credit split across two returns of a cancelled order cannot exceed what is left to refund', async () => {
  const w = await world();
  const o = await w.order();
  const r1 = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item 1', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-14T20:00:00Z') } });
  const r2 = await prisma.orderReturn.create({ data: { orderId: o.id, itemName: 'made up item 2', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-14T20:00:00Z') } });
  const c = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(c.id, 'order_charge', o.id, 5000);
  const credit = await w.row(10000, '2027-02-20', 'ACME STORE REFUND');
  const split = (id: number, a: number, b: number) => bank.applyMatchAction(w.user, id, { action: 'split', parts: [{ kind: 'order', orderId: o.id, returnId: r1.id, cents: a }, { kind: 'order', orderId: o.id, returnId: r2.id, cents: b }] });
  await rejects(split(credit.id, 5000, 5000), 409, /more than what is left/);
  assert.deepEqual(await w.kinds(credit.id), []);
  const ok = await w.row(5000, '2027-02-21', 'ACME STORE REFUND');
  await split(ok.id, 2000, 3000);
  assert.equal(await w.status(ok.id), 'matched');
});

test('a credit on another card cannot be hand-linked to a cancelled order or a return charged on a different card', async () => {
  const w = await world();
  const cardB = await prisma.creditCard.create({ data: { userId: w.user, name: 'Other Card', last4: '9999' } });
  const acctB = await prisma.bankAccount.create({ data: { userId: w.user, provider: 'ofx', providerAccountId: `ofxb:${w.user}`, name: 'Card B', creditCardId: cardB.id, ledgerAccountId: (await prisma.ledgerAccount.findFirstOrThrow({ where: { userId: w.user } })).id } });
  const o = await w.order();
  const c = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(c.id, 'order_charge', o.id, 5000);
  const credit = await w.rowOn(acctB.id, 5000, '2027-02-20', 'ACME STORE REFUND');
  await rejects(bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id }), 409, /different card/);
  assert.deepEqual(await w.kinds(credit.id), []);
  const o2 = await w.order({ cancelled: false });
  const ret = await prisma.orderReturn.create({ data: { orderId: o2.id, itemName: 'made up item', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-14T20:00:00Z') } });
  await rejects(bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o2.id, returnId: ret.id }), 409, /different card/);
  const same = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, same.id, { action: 'link', orderId: o.id });
  assert.deepEqual(await w.kinds(same.id), ['order_cancel_refund']);
});

test('a Darkbloom cost refund needs a mapped account, on the hand link and on auto-link', async () => {
  const w = await world({ auto: true });
  // The charge was linked while the account was mapped; the account is unmapped now (no card, no ledger account), so the matcher still offers the refund there.
  const unmapped = await prisma.bankAccount.create({ data: { userId: w.user, provider: 'ofx', providerAccountId: `ofxu:${w.user}`, name: 'Unmapped' } });
  const o = await w.order({ blockedAddressPattern: 'fake street', ignoredByRule: true });
  const c = await w.rowOn(unmapped.id, -5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(c.id, 'darkbloom_cost', o.id, 5000);
  const credit = await w.rowOn(unmapped.id, 5000, '2027-02-20', 'ACME STORE REFUND');
  await rejects(bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id }), 409, /not in your books/);
  await bank.runMatching(w.user);
  assert.equal(await w.status(credit.id), 'suggested'); // offered, but never linked on its own
  assert.deepEqual(await w.kinds(credit.id), []);
  // control: a mapped account takes the same refund by auto-link
  const w2 = await world({ auto: true });
  const o2 = await w2.order({ blockedAddressPattern: 'fake street', ignoredByRule: true });
  const c2 = await w2.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w2.link(c2.id, 'darkbloom_cost', o2.id, 5000);
  const mapped = await w2.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.runMatching(w2.user);
  assert.equal(await w2.status(mapped.id), 'matched');
  assert.deepEqual(await w2.kinds(mapped.id), ['darkbloom_cost_refund']);
});

test('a Darkbloom charge from before go-live that is refunded after go-live nets to zero across the accounts', async () => {
  const w = await world({ goLive: '2027-02-10' });
  const o = await w.order({ blockedAddressPattern: 'fake street', ignoredByRule: true });
  const charge = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(charge.id, 'darkbloom_cost', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id });
  const es = await prisma.journalEntry.findMany({ where: { userId: w.user, reversedAt: null }, include: { lines: { include: { account: true } } } });
  const net = new Map<string, number>();
  for (const e of es.filter(x => x.source === 'bank')) for (const l of e.lines) net.set(l.account.code, (net.get(l.account.code) ?? 0) + l.amountCents);
  assert.equal(net.size, 2); // only the card and opening equity move; the unposted charge left nothing for the Darkbloom account to offset
  assert.equal([...net.values()].sort((a, b) => a - b).join(), '-5000,5000');
  assert.equal([...net.values()].reduce((x, v) => x + v, 0), 0);
  assert.equal(es.filter(e => e.sourceKey === `bank:${credit.id}:opening`).length, 1);
});

test('a refund on a card record with the same last 4 (alias card) links, for a return and for a cancelled order', async () => {
  const w = await world();
  const alias = await prisma.creditCard.create({ data: { userId: w.user, name: 'Same Card Old Record', last4: '7316' } });
  await prisma.bankAccount.updateMany({ where: { userId: w.user }, data: { last4: '7316' } });
  const o = await w.order({ cardId: alias.id });
  const c = await w.row(-5000, '2027-02-03', 'ACME STORE PURCHASE');
  await w.link(c.id, 'order_charge', o.id, 5000);
  const credit = await w.row(5000, '2027-02-20', 'ZZZ CREDIT');
  await bank.applyMatchAction(w.user, credit.id, { action: 'link', orderId: o.id });
  assert.deepEqual(await w.kinds(credit.id), ['order_cancel_refund']);
  const o2 = await w.order({ cancelled: false, cardId: alias.id });
  const ret = await prisma.orderReturn.create({ data: { orderId: o2.id, itemName: 'made up', status: 'refunded', refundAmount: 50, refundedAt: new Date('2027-02-08T20:00:00Z') } });
  const credit2 = await w.row(5000, '2027-02-20', 'ACME STORE REFUND');
  await bank.applyMatchAction(w.user, credit2.id, { action: 'link', orderId: o2.id, returnId: ret.id });
  assert.deepEqual(await w.kinds(credit2.id), ['order_refund']);
});

test('Darkbloom: one charge before go-live and one after, both refunded, nets to zero on due to owner and clears opening equity once', async () => {
  const { desiredBankEntries } = await import('../bankPostings.ts');
  const es = desiredBankEntries({
    rows: [
      { id: 1, accountId: 1, postedDate: '2027-02-05', amountCents: -3000, pending: false, description: 'ACME A' },
      { id: 2, accountId: 1, postedDate: '2027-02-12', amountCents: -3000, pending: false, description: 'ACME B' },
      { id: 3, accountId: 1, postedDate: '2027-02-20', amountCents: 3000, pending: false, description: 'ACME REFUND 1' },
      { id: 4, accountId: 1, postedDate: '2027-02-21', amountCents: 3000, pending: false, description: 'ACME REFUND 2' },
    ],
    links: [
      { txnId: 1, kind: 'darkbloom_cost', refId: 7, amountCents: 3000 }, { txnId: 2, kind: 'darkbloom_cost', refId: 7, amountCents: 3000 },
      { txnId: 3, kind: 'darkbloom_cost_refund', refId: 7, amountCents: 3000 }, { txnId: 4, kind: 'darkbloom_cost_refund', refId: 7, amountCents: 3000 },
    ],
    accounts: [{ id: 1, creditCardId: 1, ledgerAccountId: null }], orderDays: new Map([[7, '2027-02-01']]), goLive: '2027-02-10',
  });
  const sum = (a: string) => es.flatMap(e => e.lines).filter(l => l.account === a).reduce((x, l) => x + l.amountCents, 0);
  assert.deepEqual({ due: sum('due_to_owner'), obe: sum('opening_balance_equity') }, { due: 0, obe: -3000 });
});

test('Darkbloom: a charge and its refund both before go-live leave opening equity alone when a later charge is refunded after go-live', async () => {
  const { desiredBankEntries } = await import('../bankPostings.ts');
  const run = (preRefund: number, postRefund: number) => {
    const es = desiredBankEntries({
      rows: [
        { id: 1, accountId: 1, postedDate: '2027-02-05', amountCents: -3000, pending: false, description: 'ACME A' },
        { id: 2, accountId: 1, postedDate: '2027-02-07', amountCents: preRefund, pending: false, description: 'ACME REFUND PRE' },
        { id: 3, accountId: 1, postedDate: '2027-02-12', amountCents: -3000, pending: false, description: 'ACME B' },
        { id: 4, accountId: 1, postedDate: '2027-02-20', amountCents: postRefund, pending: false, description: 'ACME REFUND POST' },
      ],
      links: [
        { txnId: 1, kind: 'darkbloom_cost', refId: 7, amountCents: 3000 }, { txnId: 2, kind: 'darkbloom_cost_refund', refId: 7, amountCents: preRefund },
        { txnId: 3, kind: 'darkbloom_cost', refId: 7, amountCents: 3000 }, { txnId: 4, kind: 'darkbloom_cost_refund', refId: 7, amountCents: postRefund },
      ],
      accounts: [{ id: 1, creditCardId: 1, ledgerAccountId: null }], orderDays: new Map([[7, '2027-02-01']]), goLive: '2027-02-10',
    });
    const sum = (a: string) => es.flatMap(e => e.lines).filter(l => l.account === a).reduce((x, l) => x + l.amountCents, 0);
    return { due: sum('due_to_owner'), obe: sum('opening_balance_equity') };
  };
  assert.deepEqual(run(3000, 3000), { due: 0, obe: 0 });
  assert.deepEqual(run(1000, 3000), { due: 2000, obe: -2000 }); // 2000 clears opening equity; 1000 reverses the later charge, leaving 2000 of it owed
});
