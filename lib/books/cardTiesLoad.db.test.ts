// DB-level test of the learned card ties (loadLearned) and the manual link card guard, against a real SQLite file. Invented data only.
// Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'ties-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('../db.ts');
const { loadLearned, orderCardOkForAccount, loadTieView, loadOverrides, saveOverrides } = await import('./cardTiesLoad.ts');
const { applyTieAction, tieBlockShown, tiesUnder } = await import('./cardTies.ts');
const svc = await import('./bank/service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function setup(name: string) {
  const userId = (await prisma.user.create({ data: { name } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Store card A', last4: '4242' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `ofx:${name}`, name: 'Bank acct' } });
  let n = 0;
  const order = (cardId: number | null) => prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `T-${name}-${++n}`, orderDate: new Date('2027-02-05T20:00:00Z'), cost: 10, cardId } });
  const row = (cents = -1000) => prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `r${++n}`, source: 'ofx', postedDate: '2027-02-10', amountCents: cents, description: 'made up' } });
  const link = (txnId: number, refId: number, matchedBy: string) => prisma.bankMatch.create({ data: { userId, txnId, kind: 'order_charge', refId, amountCents: 1000, matchedBy } });
  return { userId, card, acct, order, row, link };
}

test('only links the owner made (matchedBy user) teach a tie, and two distinct orders on two distinct rows are needed', async () => {
  const { userId, card, acct, order, row, link } = await setup('a');
  for (const by of ['auto:amazon_payment', 'rule:7']) await link((await row()).id, (await order(card.id)).id, by);
  assert.deepEqual((await loadLearned(userId)).learned, []); // automatic links are not confirmations
  const o1 = await order(card.id);
  await link((await row()).id, o1.id, 'user');
  assert.deepEqual((await loadLearned(userId)).learned, []); // one confirmation
  await link((await row()).id, o1.id, 'user'); // the same order on a second row
  assert.deepEqual((await loadLearned(userId)).learned, []);
  await link((await row()).id, (await order(card.id)).id, 'user');
  assert.deepEqual((await loadLearned(userId)).learned.map(t => [t.cardId, t.accountId]), [[card.id, acct.id]]);
});

test('manual link guard: the same last 4 on another card record is allowed; a different last 4 is refused', async () => {
  const { userId, card, order } = await setup('b');
  const cardB = await prisma.creditCard.create({ data: { userId, name: 'Store card B', last4: '1357' } });
  const cardC = await prisma.creditCard.create({ data: { userId, name: 'Store card C', last4: '2468' } });
  await prisma.creditCardLastFour.create({ data: { cardId: cardC.id, last4: '9999' } });
  const bank = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:b2', name: 'Tied acct', last4: '4242', creditCardId: cardB.id } });
  assert.equal(await orderCardOkForAccount(userId, bank.id, card.id), true);  // card A also ends 4242
  assert.equal(await orderCardOkForAccount(userId, bank.id, cardC.id), false); // other last 4s, no tie
  await prisma.bankAccount.update({ where: { id: bank.id }, data: { last4: '9999' } });
  assert.equal(await orderCardOkForAccount(userId, bank.id, cardC.id), true);  // via an additional last 4
  await prisma.bankAccount.update({ where: { id: bank.id }, data: { last4: null } });
  assert.equal(await orderCardOkForAccount(userId, bank.id, card.id), false);  // no last 4: old rule
  // through the real link and split paths
  await prisma.bankAccount.update({ where: { id: bank.id }, data: { last4: '4242' } });
  const o = await order(card.id), o2 = await order(card.id), oC = await order(cardC.id);
  let k = 0;
  const brow = () => prisma.bankTransaction.create({ data: { userId, bankAccountId: bank.id, providerTxnId: `b${++k}`, source: 'ofx', postedDate: '2027-02-10', amountCents: -1000, description: 'made up' } });
  const t = await brow(), t2 = await brow(), t3 = await brow();
  await svc.applyMatchAction(userId, t.id, { action: 'link', orderId: o.id });
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 1);
  await svc.applyMatchAction(userId, t2.id, { action: 'split', parts: [{ cents: 600, kind: 'order', orderId: o2.id }, { cents: 400, kind: 'personal' }] });
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t2.id } }), 2);
  await assert.rejects(svc.applyMatchAction(userId, t3.id, { action: 'link', orderId: oC.id }), /different card/);
  await assert.rejects(svc.applyMatchAction(userId, t3.id, { action: 'split', parts: [{ cents: 600, kind: 'order', orderId: oC.id }, { cents: 400, kind: 'personal' }] }), /different card/);
});

test('a learned tie removed from a bare account comes back in the route view with that account, and can be restored there', async () => {
  const { userId, card, acct, order, row, link } = await setup('c'); // acct: no card, no last 4
  for (let i = 0; i < 2; i++) await link((await row()).id, (await order(card.id)).id, 'user');
  assert.deepEqual(await loadTieView(userId), { ties: [{ cardId: card.id, accountId: acct.id, links: 2, source: 'learned' }], removed: [] });
  await saveOverrides(userId, applyTieAction(await loadOverrides(userId), 'remove', card.id));
  const v = await loadTieView(userId);
  assert.deepEqual(v, { ties: [], removed: [{ cardId: card.id, accountId: acct.id }] });
  assert.equal(tieBlockShown({ id: acct.id, creditCardId: null, last4: null }, v), true);
  assert.deepEqual(tiesUnder(acct.id, v, [card], new Set()).restorable, [card.id]);
});
