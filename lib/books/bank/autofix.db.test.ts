// DB tests for the matcher's auto-fixes (named-order swap, near order number, rewards, Personal by precedent) against a real
// SQLite file (migrations applied). Invented data only. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'autofix-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const svc = await import('./service.ts');
const { loadDebitLinks } = await import('./cardPaymentsLoad.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const NUM_A = '2000111122223333', NUM_B = '2000999988887777', NUM_B_NEAR = '2000999988887799';

/** A user with one card, one card account, orders A and B ($100 exact, same card, same day) and a row-maker. */
async function world(name: string) {
  const userId = (await prisma.user.create({ data: { name } })).id;
  const card = await prisma.creditCard.create({ data: { userId, name: 'Test Card', last4: '4242' } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `ofx:${name}`, name: 'Card', last4: '4242', creditCardId: card.id } });
  const order = (orderNumber: string, extra: Record<string, unknown> = {}) => prisma.order.create({ data: {
    userId, platform: 'Acme', orderNumber, orderDate: new Date('2027-02-01T20:00:00Z'), cost: 100, subtotalAmount: 100, taxAmount: 0, cardId: card.id, ...extra,
  } });
  let n = 0;
  const row = (amountCents: number, postedDate: string, description: string) =>
    prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: `${name}-${n++}`, source: 'ofx', postedDate, amountCents, description } });
  const link = async (txnId: number, orderId: number, cents: number, matchedBy: string) => {
    await prisma.bankMatch.create({ data: { userId, txnId, kind: 'order_charge', refId: orderId, amountCents: cents, matchedBy } });
    await prisma.bankTransaction.update({ where: { id: txnId }, data: { matchStatus: 'matched' } });
  };
  const holders = async (orderId: number) => (await prisma.bankMatch.findMany({ where: { userId, kind: 'order_charge', refId: orderId }, orderBy: { txnId: 'asc' } })).map(l => l.txnId);
  return { userId, card, acct, order, row, link, holders };
}

test('swap: an auto amount-only pick moves to the one free order, the row naming its order takes it, and the move is noted', async () => {
  const w = await world('swapok');
  const a = await w.order(NUM_A), b = await w.order(NUM_B);
  const x = await w.row(-10000, '2027-02-03', 'ACME MASKED 0042');
  await w.link(x.id, a.id, 10000, 'auto:amount');
  const t = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.holders(a.id), [t.id]);
  assert.deepEqual(await w.holders(b.id), [x.id]);
  const moved = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: x.id, kind: 'order_charge' } });
  assert.equal(moved.matchedBy, 'auto:named_swap');
  assert.match(moved.note ?? '', new RegExp(`^Moved from order #${a.id} \\(auto:amount\\)`));
});

test('swap: a link a person made is never moved', async () => {
  const w = await world('swapuser');
  const a = await w.order(NUM_A), b = await w.order(NUM_B);
  const x = await w.row(-10000, '2027-02-03', 'ACME MASKED 0042');
  await w.link(x.id, a.id, 10000, 'user');
  const t = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.holders(a.id), [x.id]);
  assert.deepEqual(await w.holders(b.id), []);
  assert.equal((await prisma.bankMatch.findFirstOrThrow({ where: { txnId: x.id } })).matchedBy, 'user');
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 0);
});

test('one order never gets two charges: B was linked by number earlier in the run, so the swap leaves it alone', async () => {
  const w = await world('twoa');
  const a = await w.order(NUM_A), b = await w.order(NUM_B);
  const x = await w.row(-10000, '2027-02-03', 'ACME MASKED 0042');
  await w.link(x.id, a.id, 10000, 'auto:amount');
  const t = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  const wRow = await w.row(-10000, '2027-02-04', `ACME ${NUM_B}`);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.holders(b.id), [wRow.id]);
  assert.deepEqual(await w.holders(a.id), [x.id]);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: t.id } }), 0);
  await svc.runMatching(w.userId); // a second run changes nothing
  assert.deepEqual(await w.holders(b.id), [wRow.id]);
});

test('one order never gets two charges: two rows naming A that both fit B are both left alone', async () => {
  const w = await world('twob');
  const a = await w.order(NUM_A), b = await w.order(NUM_B);
  const x = await w.row(-10000, '2027-02-03', 'ACME MASKED 0042');
  await w.link(x.id, a.id, 10000, 'auto:amount');
  const t1 = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  const t2 = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.holders(a.id), [x.id]);
  assert.deepEqual(await w.holders(b.id), []);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: { in: [t1.id, t2.id] } } }), 0);
});

test('one order never gets two charges: a swap onto B and a near-number pick on B do not both happen', async () => {
  const w = await world('twoc');
  const a = await w.order(NUM_A), b = await w.order(NUM_B);
  const x = await w.row(-10000, '2027-02-03', 'ACME MASKED 0042');
  await w.link(x.id, a.id, 10000, 'auto:amount');
  const t = await w.row(-10000, '2027-02-04', `ACME ${NUM_A}`);
  const near = await w.row(-10000, '2027-02-04', `ACME ${NUM_B_NEAR}`);
  await svc.runMatching(w.userId);
  assert.ok((await w.holders(b.id)).length <= 1);
  assert.deepEqual(await w.holders(b.id), []);
  assert.deepEqual(await w.holders(a.id), [x.id]);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: { in: [t.id, near.id] } } }), 0);
});

test('near number: one digit pair off links to the order its amount fits', async () => {
  const w = await world('near');
  const b = await w.order(NUM_B);
  const near = await w.row(-10000, '2027-02-04', `ACME ${NUM_B_NEAR}`);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.holders(b.id), [near.id]);
  assert.equal((await prisma.bankMatch.findFirstOrThrow({ where: { txnId: near.id } })).matchedBy, 'auto:order_number_near');
});

test('rewards: one receivable is never cleared by two credits; a lone redemption still links', async () => {
  const w = await world('rewards2');
  const o = await w.order('2000555566667777', { cashbackAmount: 5 });
  const c1 = await w.row(500, '2027-02-20', 'MANUAL REWARDS REDEMPTION');
  const c2 = await w.row(500, '2027-02-21', 'MANUAL REWARDS REDEMPTION');
  await svc.runMatching(w.userId);
  assert.equal(await prisma.bankMatch.count({ where: { userId: w.userId, kind: 'cashback', refId: o.id } }), 0);
  assert.deepEqual((await prisma.bankTransaction.findMany({ where: { id: { in: [c1.id, c2.id] } }, orderBy: { id: 'asc' } })).map(r => r.matchStatus), ['suggested', 'suggested']);
  // control: with one credit and one receivable the redemption links on its own
  const lone = await world('rewards1');
  const o1 = await lone.order('2000555566668888', { cashbackAmount: 5 });
  const c = await lone.row(500, '2027-02-20', 'MANUAL REWARDS REDEMPTION');
  await svc.runMatching(lone.userId);
  const links = await prisma.bankMatch.findMany({ where: { txnId: c.id } });
  assert.deepEqual(links.map(l => [l.kind, l.refId, l.matchedBy]), [['cashback', o1.id, 'auto:rewards']]);
});

test('rewards: two shipments of one order, each paid by its own redemption, both link', async () => {
  const w = await world('rewards3');
  const o = await w.order('2000555566669999', { cashbackAmount: 5 }); // cost 100
  for (const [cents, day] of [[6000, '2027-02-10'], [4000, '2027-02-12']] as const) {
    const t = await w.row(-cents, day, 'ACME');
    await prisma.bankMatch.create({ data: { userId: w.userId, txnId: t.id, kind: 'order_charge', refId: o.id, amountCents: cents } });
    await prisma.bankTransaction.update({ where: { id: t.id }, data: { matchStatus: 'matched' } });
  }
  const c1 = await w.row(300, '2027-02-14', 'MANUAL REWARDS REDEMPTION');
  const c2 = await w.row(200, '2027-02-14', 'MANUAL REWARDS REDEMPTION');
  await svc.runMatching(w.userId);
  await svc.runMatching(w.userId);
  const links = await prisma.bankMatch.findMany({ where: { userId: w.userId, kind: 'cashback' }, orderBy: { txnId: 'asc' } });
  assert.deepEqual(links.map(l => [l.txnId, l.refId, l.amountCents, l.matchedBy]), [[c1.id, o.id, 300, 'auto:rewards'], [c2.id, o.id, 200, 'auto:rewards']]);
});

test('rewards: one that pays less than its charge earned links to it only once it has settled', async () => {
  const day = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const short = async (name: string, num: string, charged: number, credited: number) => {
    const w = await world(name);
    const o = await w.order(num, { cashbackAmount: 5, orderDate: new Date(`${day(charged + 2)}T12:00:00Z`) });
    const t = await w.row(-10000, day(charged), 'ACME');
    await w.link(t.id, o.id, 10000, 'user');
    const c = await w.row(300, day(credited), 'MANUAL REWARDS REDEMPTION');
    await upsertSetting(w.userId, 'accounting.autoMatch', 'true'); // must not link a guess any sooner
    await svc.runMatching(w.userId);
    return { o, links: await prisma.bankMatch.findMany({ where: { txnId: c.id } }), status: (await prisma.bankTransaction.findUniqueOrThrow({ where: { id: c.id } })).matchStatus };
  };
  const old = await short('rewards4', '2000555566660001', 12, 8);
  assert.deepEqual(old.links.map(l => [l.kind, l.refId, l.amountCents, l.matchedBy]), [['cashback', old.o.id, 300, 'auto:rewards']]);
  const recent = await short('rewards5', '2000555566660002', 4, 1);
  assert.deepEqual([recent.links.length, recent.status], [0, 'suggested']);
});

test('rewards: one bigger than its order earned never spills onto the next order', async () => {
  const w = await world('rewards6'), day = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  await upsertSetting(w.userId, 'accounting.autoMatch', 'true');
  for (const [num, d] of [['2000555566660003', 12], ['2000555566660004', 11]] as const) {
    const o = await w.order(num, { cashbackAmount: 5, orderDate: new Date(`${day(14)}T12:00:00Z`) });
    await w.link((await w.row(-10000, day(d), 'ACME')).id, o.id, 10000, 'user');
  }
  const c = await w.row(700, day(8), 'MANUAL REWARDS REDEMPTION'); // the first order was paid 7%, saved at 5%
  await svc.runMatching(w.userId);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: c.id } }), 0);
});

test('rewards: a guess never holds back the exact credit of the same order', async () => {
  const w = await world('rewards7');
  const o = await w.order('2000555566660005', { cashbackAmount: 5 }); // cost 100
  await w.link((await w.row(-6000, '2027-02-10', 'ACME')).id, o.id, 6000, 'user');
  await w.link((await w.row(-4000, '2027-02-11', 'ACME')).id, o.id, 4000, 'user');
  const guess = await w.row(250, '2027-02-14', 'MANUAL REWARDS REDEMPTION');
  const exact = await w.row(300, '2027-02-14', 'MANUAL REWARDS REDEMPTION');
  await svc.runMatching(w.userId);
  assert.deepEqual((await prisma.bankMatch.findMany({ where: { txnId: { in: [guess.id, exact.id] } } })).map(l => [l.txnId, l.refId, l.amountCents]), [[exact.id, o.id, 300]]);
});

test('rewards: three equal shipments, each reward rounded up a cent, all link', async () => {
  const w = await world('rewards8');
  const o = await w.order('2000555566660006', { cost: 809.91, subtotalAmount: 809.91, cashbackAmount: 64.79 });
  for (const d of ['2027-02-09', '2027-02-10', '2027-02-11']) await w.link((await w.row(-26997, d, 'ACME')).id, o.id, 26997, 'user');
  for (const d of ['2027-02-13', '2027-02-14', '2027-02-15']) await w.row(2160, d, 'MANUAL REWARDS REDEMPTION');
  for (let i = 0; i < 3; i++) await svc.runMatching(w.userId);
  assert.deepEqual((await prisma.bankMatch.findMany({ where: { userId: w.userId, kind: 'cashback' } })).map(l => [l.refId, l.amountCents]), [[o.id, 2160], [o.id, 2160], [o.id, 2160]]);
});

test('precedent: same text but a far amount stays open; a near amount links Personal', async () => {
  const w = await world('prec');
  const past = async (id: string, desc: string) => {
    const r = await w.row(-700, '2027-01-10', desc);
    await prisma.bankMatch.create({ data: { userId: w.userId, txnId: r.id, kind: 'personal', refId: 0, amountCents: 700, matchedBy: 'user' } });
    await prisma.bankTransaction.update({ where: { id: r.id }, data: { matchStatus: 'matched' } });
    void id;
  };
  await past('1', 'CAFE LUNA #1'); await past('2', 'CAFE LUNA #2');
  const near = await w.row(-750, '2027-02-05', 'CAFE LUNA #77');
  const far = await w.row(-9000, '2027-02-05', 'CAFE LUNA #78');
  await svc.runMatching(w.userId);
  const nl = await prisma.bankMatch.findFirstOrThrow({ where: { txnId: near.id } });
  assert.deepEqual([nl.kind, nl.matchedBy], ['personal', 'auto:precedent']);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: far.id } }), 0);
  assert.notEqual((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: far.id } })).matchStatus, 'matched');
});

test('precedent: a card payment the user once marked Personal is suggested as a card payment, never linked Personal or personal_like', async () => {
  const w = await world('precard');
  const checking = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:precard-chk', name: 'Checking', last4: '9999' } });
  const mk = (cents: number, date: string, desc: string, n: number) => prisma.bankTransaction.create({ data: { userId: w.userId, bankAccountId: checking.id, providerTxnId: `precard-chk-${n}`, source: 'ofx', postedDate: date, amountCents: cents, description: desc } });
  for (const n of [1, 2]) {
    const r = await mk(-70000, '2027-01-10', `TEST CARD PAYMENT ${n}`, n);
    await prisma.bankMatch.create({ data: { userId: w.userId, txnId: r.id, kind: 'personal', refId: 0, amountCents: 70000, matchedBy: 'user' } });
    await prisma.bankTransaction.update({ where: { id: r.id }, data: { matchStatus: 'matched' } });
  }
  const pay = await mk(-70000, '2027-02-05', 'TEST CARD PAYMENT 77', 3);
  await svc.runMatching(w.userId);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: pay.id } }), 0);
  const after = await prisma.bankTransaction.findUniqueOrThrow({ where: { id: pay.id } });
  assert.equal(after.matchStatus, 'suggested');
  assert.equal(JSON.parse(after.suggestion ?? '{}').kind, 'card_payment');
});

/** A world with a checking account (9999) beside the card account (4242), and a row-maker for either. */
async function payWorld(name: string) {
  const w = await world(name);
  const checking = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: `ofx:${name}-chk`, name: 'Checking', last4: '9999' } });
  let n = 0;
  const mk = (accountId: number, amountCents: number, postedDate: string, description: string, pending = false) =>
    prisma.bankTransaction.create({ data: { userId: w.userId, bankAccountId: accountId, providerTxnId: `${name}-p${n++}`, source: 'ofx', postedDate, amountCents, description, pending } });
  const state = async (...ids: number[]) => (await prisma.bankTransaction.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })).map(r => [r.matchStatus, r.noRule]);
  const links = async (id: number) => (await prisma.bankMatch.findMany({ where: { txnId: id } })).map(l => [l.kind, l.refId, l.matchedBy]);
  return { ...w, checking, mk, state, links };
}

test('card payment: a debit naming the card by its last four and an issuer form link; undone, they stay apart', async () => {
  const w = await payWorld('cpauto');
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), [['transfer', c.id, 'auto:card_payment']]);
  await svc.applyMatchAction(w.userId, c.id, { action: 'reset' });
  assert.deepEqual(await w.state(d.id, c.id), [['suggested', true], ['suggested', true]]); // offered again, never linked again
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  assert.deepEqual((await w.state(d.id, c.id)).map(x => x[0]), ['suggested', 'suggested']);
});

test('card payment: undoing one linked by hand also keeps the pair out of the auto step; a bank-to-bank undo does not', async () => {
  const w = await payWorld('cphand');
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  await svc.applyMatchAction(w.userId, d.id, { action: 'transfer', partnerId: c.id });
  assert.deepEqual(await w.links(d.id), [['transfer', c.id, 'user']]);
  await svc.applyMatchAction(w.userId, d.id, { action: 'reset' });
  assert.deepEqual(await w.state(d.id, c.id), [['suggested', true], ['suggested', true]]); // offered again, never linked again
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  assert.deepEqual((await w.state(d.id, c.id)).map(x => x[0]), ['suggested', 'suggested']);
  // control: two bank accounts linked by hand and undone are not marked
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:cphand-sav', name: 'Savings', last4: '8888' } });
  const out = await w.mk(w.checking.id, -12300, '2027-02-10', 'TRANSFER TO SAV');
  const into = await w.mk(savings.id, 12300, '2027-02-10', 'TRANSFER FROM CHK');
  await svc.applyMatchAction(w.userId, out.id, { action: 'transfer', partnerId: into.id });
  await svc.applyMatchAction(w.userId, out.id, { action: 'reset' });
  assert.deepEqual((await w.state(out.id, into.id)).map(s => s[1]), [false, false]);
});

test('card payment: undoing a hand card_payment link keeps the debit and the card\'s own credit out of the auto step', async () => {
  const w = await payWorld('cpcard');
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  // the card's credits that are not this payment's: another amount, out of the window
  const other = await w.mk(w.acct.id, 30100, '2027-02-06', 'PAYMENT THANK YOU');
  const far = await w.mk(w.acct.id, 30000, '2027-03-20', 'PAYMENT THANK YOU');
  await svc.applyMatchAction(w.userId, d.id, { action: 'card_payment', cardAccountId: w.acct.id });
  assert.deepEqual(await w.links(d.id), [['card_payment', w.acct.id, 'user']]);
  await svc.applyMatchAction(w.userId, d.id, { action: 'reset' });
  assert.deepEqual((await w.state(d.id, c.id)).map(s => s[1]), [true, true]);
  assert.deepEqual((await w.state(other.id, far.id)).map(s => s[1]), [false, false]);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  assert.deepEqual((await w.state(d.id, c.id)).map(x => x[0]), ['suggested', 'suggested']); // offered, never linked again
});

test('card payment: another payment of the amount still pending is a rival; the pending copy of the debit itself is not', async () => {
  const w = await payWorld('cppend');
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  const rival = await w.mk(w.checking.id, -30000, '2027-02-06', 'MOBILE PMT', true);
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.equal(await prisma.bankMatch.count({ where: { txnId: rival.id } }), 0);
  const v = await payWorld('cppend2');
  const d2 = await v.mk(v.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const c2 = await v.mk(v.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  await v.mk(v.checking.id, -30000, '2027-02-04', 'ONLINE PAYMENT TO CARD 4242', true);
  await svc.runMatching(v.userId);
  assert.deepEqual(await v.links(d2.id), [['transfer', c2.id, 'auto:card_payment']]);
  void c;
});

test('card payment: a payee-less text linked once by hand does not link the next pair (round 8)', async () => {
  for (const txt of ['ONLINE PAYMENT', 'ONLINE PMTS', 'AUTO PAYMENT']) {
    const w = await payWorld(`cponce-${txt.replace(/\W/g, '')}`);
    const d0 = await w.mk(w.checking.id, -10000, '2027-01-05', txt);
    const c0 = await w.mk(w.acct.id, 10000, '2027-01-06', 'PAYMENT THANK YOU');
    await svc.applyMatchAction(w.userId, d0.id, { action: 'transfer', partnerId: c0.id });
    const d = await w.mk(w.checking.id, -30000, '2027-02-05', txt);
    const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
    await svc.runMatching(w.userId);
    assert.deepEqual(await w.links(d.id), [], txt);
    assert.deepEqual(await w.links(c.id), [], txt);
  }
});

test('card payment: the owner\'s exact pair, linked twice by hand, links the next one; another bank account\'s does not', async () => {
  const w = await payWorld('cptwice');
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:cptwice-sav', name: 'Savings', last4: '8888' } });
  for (const [i, cents] of [[0, 10000], [1, 11000]] as const) {
    const d0 = await w.mk(w.checking.id, -cents, `2027-01-0${5 + i * 3}`, 'ONLINE PMTS');
    const c0 = await w.mk(w.acct.id, cents, `2027-01-0${6 + i * 3}`, 'PAYMENT THANK YOU');
    await svc.applyMatchAction(w.userId, d0.id, { action: 'transfer', partnerId: c0.id });
  }
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PMTS');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  const ds = await w.mk(savings.id, -40000, '2027-02-15', 'ONLINE PMTS');
  const cs = await w.mk(w.acct.id, 40000, '2027-02-16', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), [['transfer', c.id, 'auto:card_payment']]);
  assert.deepEqual(await w.links(ds.id), []);
  assert.deepEqual(await w.links(cs.id), []);
});

test('card payment: the same amount to the card twice in a week is a tie: nothing links', async () => {
  const w = await payWorld('cptie');
  const d1 = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  const d2 = await w.mk(w.checking.id, -30000, '2027-02-03', 'CARD PMT 4242');
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual([await w.links(d1.id), await w.links(d2.id), await w.links(c.id)], [[], [], []]);
  assert.equal((await w.state(c.id))[0][0], 'suggested');
});

test('card payment (no card-side row): a learned text never pays a card the debit does not name, from another account, or once', async () => {
  const w = await payWorld('cpmain');
  const card2 = await prisma.creditCard.create({ data: { userId: w.userId, name: 'Orbit', last4: '5555' } });
  const acct2 = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:cpmain-c2', name: 'Orbit', last4: '5555', creditCardId: card2.id } });
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:cpmain-sav', name: 'Savings', last4: '8888' } });
  await w.mk(acct2.id, -100, '2026-11-01', 'OLD ORBIT CHARGE');
  const handPair = async (desc: string, cents: number, day: number) => {
    const d0 = await w.mk(w.checking.id, -cents, `2027-02-${String(day).padStart(2, '0')}`, desc);
    const c0 = await w.mk(w.acct.id, cents, `2027-02-${String(day + 1).padStart(2, '0')}`, 'PAYMENT THANK YOU');
    await svc.applyMatchAction(w.userId, d0.id, { action: 'transfer', partnerId: c0.id });
  };
  await handPair('ONLINE PAYMENT TO CARD 4242', 10000, 5);
  // once by hand: an older debit of that text is suggested at most
  const once = await w.mk(w.checking.id, -45000, '2027-01-02', 'ONLINE PAYMENT TO CARD 4242');
  // the round 8 case: the text naming another card
  const other = await w.mk(w.checking.id, -45600, '2027-01-03', 'ONLINE PAYMENT TO CARD 5555');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(once.id), []);
  assert.deepEqual(await w.links(other.id), []);
  await handPair('ONLINE PAYMENT TO CARD 4242', 11000, 15);
  const fromSav = await w.mk(savings.id, -45700, '2027-01-04', 'ONLINE PAYMENT TO CARD 4242');
  await svc.runMatching(w.userId);
  // twice by hand: the older debit of the exact text from the same account pays the card; the other card's and the other account's do not
  assert.deepEqual(await w.links(once.id), [['card_payment', w.acct.id, 'auto:card_payment']]);
  assert.deepEqual((await w.links(other.id)).filter(l => l[1] === w.acct.id), []);
  assert.deepEqual(await w.links(fromSav.id), []);
});

// ---- round 10 ----
const r10Orbit = async (w: Awaited<ReturnType<typeof payWorld>>, tag: string) => {
  const card2 = await prisma.creditCard.create({ data: { userId: w.userId, name: 'Orbit', last4: '5555' } });
  return prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: `ofx:${tag}-c2`, name: 'Orbit', last4: '5555', creditCardId: card2.id } });
};
const r10Hand = async (w: Awaited<ReturnType<typeof payWorld>>, desc: string, cents: number, day: string, day2: string, to: number) => {
  const d0 = await w.mk(w.checking.id, -cents, day, desc);
  const c0 = await w.mk(to, cents, day2, 'PAYMENT THANK YOU');
  await svc.applyMatchAction(w.userId, d0.id, { action: 'transfer', partnerId: c0.id });
  return { d0, c0 };
};
const r10Twice = async (w: Awaited<ReturnType<typeof payWorld>>, desc: string) => {
  await r10Hand(w, desc, 10000, '2027-02-05', '2027-02-06', w.acct.id);
  await r10Hand(w, desc, 11000, '2027-02-12', '2027-02-13', w.acct.id);
};

test('card payment round 10: controls: the round 10 worlds without the extra hand link do auto-link', async () => {
  // pair path (R9-D1 without the card payment to the other card)
  const w = await payWorld('r10c1');
  await r10Orbit(w, 'r10c1');
  await r10Twice(w, 'ONLINE PMTS');
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE PMTS');
  const c = await w.mk(w.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), [['transfer', c.id, 'auto:card_payment']]);
  // main path (R9-D2 / R9-D3 without the third link): dated before the card's history
  const v = await payWorld('r10c2');
  await r10Twice(v, 'ONLINE TRANSFER');
  const old = await v.mk(v.checking.id, -45000, '2027-01-02', 'ONLINE TRANSFER');
  await svc.runMatching(v.userId);
  assert.deepEqual(await v.links(old.id), [['card_payment', v.acct.id, 'auto:card_payment']]);
});

test('card payment: a text hand-linked twice to one card and once as a card payment to another links to the card with the matching credit', async () => {
  const w = await payWorld('r10d1');
  const acct2 = await r10Orbit(w, 'r10d1');
  await r10Twice(w, 'ONLINE PMTS');
  await w.mk(acct2.id, -100, '2027-01-20', 'ORBIT CHARGE');
  const hand = await w.mk(w.checking.id, -12000, '2027-02-20', 'ONLINE PMTS');
  await svc.applyMatchAction(w.userId, hand.id, { action: 'card_payment', cardAccountId: acct2.id });
  assert.deepEqual(await w.links(hand.id), [['card_payment', acct2.id, 'user']]);
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE PMTS');
  const c = await w.mk(w.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), [['transfer', c.id, 'auto:card_payment']]);
  assert.deepEqual(await w.links(c.id), [['transfer', d.id, 'auto:card_payment']]);
});

test('card payment round 10: same, on the main path (a debit dated before the card history)', async () => {
  const w = await payWorld('r10d2');
  const acct2 = await r10Orbit(w, 'r10d2');
  await r10Twice(w, 'ONLINE PMTS');
  await w.mk(acct2.id, -100, '2026-12-01', 'ORBIT CHARGE');
  const hand = await w.mk(w.checking.id, -12000, '2027-02-20', 'ONLINE PMTS');
  await svc.applyMatchAction(w.userId, hand.id, { action: 'card_payment', cardAccountId: acct2.id });
  const old = await w.mk(w.checking.id, -45000, '2027-01-02', 'ONLINE PMTS');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(old.id), []);
  assert.deepEqual(await w.links(hand.id), [['card_payment', acct2.id, 'user']]);
});

test('card payment round 10: a text hand-linked twice to a card and once to a bank account never auto-links (main path)', async () => {
  const w = await payWorld('r10d3');
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:r10d3-sav', name: 'Savings', last4: '8888' } });
  await r10Twice(w, 'ONLINE TRANSFER');
  const ds = await w.mk(w.checking.id, -12000, '2027-02-20', 'ONLINE TRANSFER');
  const cs = await w.mk(savings.id, 12000, '2027-02-20', 'TRANSFER FROM CHK');
  await svc.applyMatchAction(w.userId, ds.id, { action: 'transfer', partnerId: cs.id });
  const old = await w.mk(w.checking.id, -45000, '2027-01-02', 'ONLINE TRANSFER');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(old.id), []);
  // and on the pair path
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE TRANSFER');
  const c = await w.mk(w.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
});

test('card payment round 10: undoing one of two hand links removes the evidence; existing links are not rewritten', async () => {
  const w = await payWorld('r10d4');
  await r10Hand(w, 'ONLINE PMTS', 10000, '2027-02-05', '2027-02-06', w.acct.id);
  const h2 = await r10Hand(w, 'ONLINE PMTS', 11000, '2027-02-12', '2027-02-13', w.acct.id);
  await svc.applyMatchAction(w.userId, h2.d0.id, { action: 'reset' });
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE PMTS');
  await w.mk(w.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  const h = await r10Hand(w, 'ONLINE PAYMENT TO CARD 4242', 10000, '2027-04-05', '2027-04-06', w.acct.id);
  const before = JSON.stringify([await w.links(h.d0.id), await w.links(h.c0.id)]);
  const extra = await w.mk(w.checking.id, -10000, '2027-04-06', 'ONLINE PAYMENT TO CARD 4242');
  await svc.runMatching(w.userId); await svc.runMatching(w.userId);
  assert.equal(JSON.stringify([await w.links(h.d0.id), await w.links(h.c0.id)]), before);
  assert.deepEqual(await w.links(extra.id), []);
});

test('card payment round 10: a pending row of another text is a rival, not the posted debit\'s copy; the exact copy is not', async () => {
  const w = await payWorld('r10d6');
  await r10Orbit(w, 'r10d6');
  await r10Twice(w, 'ONLINE PMTS');
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE PMTS');
  await w.mk(w.checking.id, -30000, '2027-03-06', 'ONLINE PMTS TO 5555', true);
  const c = await w.mk(w.acct.id, 30000, '2027-03-07', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  const v = await payWorld('r10d6b');
  await r10Twice(v, 'ONLINE PMTS');
  const d2 = await v.mk(v.checking.id, -30000, '2027-03-05', 'ONLINE PMTS');
  await v.mk(v.checking.id, -30000, '2027-03-04', 'online  pmts', true);
  const c2 = await v.mk(v.acct.id, 30000, '2027-03-07', 'PAYMENT THANK YOU');
  await svc.runMatching(v.userId);
  assert.deepEqual(await v.links(d2.id), [['transfer', c2.id, 'auto:card_payment']]);
});

test('card payment round 10: the card\'s credit for a debit already linked as a card payment is never linked again', async () => {
  const w = await payWorld('r10side');
  const d0 = await w.mk(w.checking.id, -30000, '2027-02-05', 'ONLINE PAYMENT TO CARD 4242');
  await svc.applyMatchAction(w.userId, d0.id, { action: 'card_payment', cardAccountId: w.acct.id });
  const c = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  const d1 = await w.mk(w.checking.id, -30000, '2027-02-07', 'ONLINE PAYMENT TO CARD 4242');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(c.id), []);
  assert.deepEqual(await w.links(d1.id), []);
  assert.deepEqual(await w.links(d0.id), [['card_payment', w.acct.id, 'user']]);
});

test('card payment round 11: another card\'s number split into digit groups on the debit is not auto-linked', async () => {
  const w = await payWorld('r11split');
  await r10Orbit(w, 'r11split');
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'ONLINE PAYMENT TO CARD 4242 TO 55 55');
  const c = await w.mk(w.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  const v = await payWorld('r11splitb'); // control: no split number
  const d2 = await v.mk(v.checking.id, -30000, '2027-03-05', 'ONLINE PAYMENT TO CARD 4242');
  const c2 = await v.mk(v.acct.id, 30000, '2027-03-06', 'PAYMENT THANK YOU');
  await svc.runMatching(v.userId);
  assert.deepEqual(await v.links(d2.id), [['transfer', c2.id, 'auto:card_payment']]);
});

test('card payment round 10: a learned debit dated inside the card\'s history is only suggested (main path)', async () => {
  const w = await payWorld('r10m17');
  await r10Twice(w, 'ONLINE PMTS'); // the card's history starts 2027-02-06
  const inside = await w.mk(w.checking.id, -45000, '2027-02-20', 'ONLINE PMTS');
  const before = await w.mk(w.checking.id, -46000, '2027-01-02', 'ONLINE PMTS');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(inside.id), []);
  assert.deepEqual((await w.state(inside.id)).map(x => x[0]), ['suggested']);
  assert.deepEqual(await w.links(before.id), [['card_payment', w.acct.id, 'auto:card_payment']]);
});

test('card payment round 10: a hand card payment of a text stops the bank-to-bank auto link too; a hand Personal of it as well', async () => {
  const w = await payWorld('r10bank');
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:r10bank-sav', name: 'Savings', last4: '8888' } });
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'TRANSFER TO SAV 8888');
  const c = await w.mk(savings.id, 30000, '2027-03-06', 'TRANSFER FROM CHK');
  const hand = await w.mk(w.checking.id, -12000, '2027-02-20', 'TRANSFER TO SAV 8888');
  await svc.applyMatchAction(w.userId, hand.id, { action: 'card_payment', cardAccountId: w.acct.id });
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.deepEqual(await w.links(c.id), []);
  const v = await payWorld('r10bank2');
  const sav2 = await prisma.bankAccount.create({ data: { userId: v.userId, provider: 'ofx', providerAccountId: 'ofx:r10bank2-sav', name: 'Savings', last4: '8888' } });
  const d2 = await v.mk(v.checking.id, -30000, '2027-03-05', 'TRANSFER TO SAV 8888');
  const c2 = await v.mk(sav2.id, 30000, '2027-03-06', 'TRANSFER FROM CHK');
  await svc.runMatching(v.userId);
  assert.deepEqual(await v.links(d2.id), [['transfer', c2.id, 'auto:transfer']], 'control');
});

test('card payment round 10: loadDebitLinks reads every hand and rule link of a debit, of any kind, and nothing else', async () => {
  const w = await payWorld('r10load');
  const savings = await prisma.bankAccount.create({ data: { userId: w.userId, provider: 'ofx', providerAccountId: 'ofx:r10load-sav', name: 'Savings', last4: '8888' } });
  const toCard = await r10Hand(w, 'ONLINE PMTS', 10000, '2027-02-05', '2027-02-06', w.acct.id);
  const cp = await w.mk(w.checking.id, -12000, '2027-02-20', 'ONLINE PMTS');
  await svc.applyMatchAction(w.userId, cp.id, { action: 'card_payment', cardAccountId: w.acct.id });
  const ds = await w.mk(w.checking.id, -13000, '2027-02-21', 'ONLINE TRANSFER');
  const cs = await w.mk(savings.id, 13000, '2027-02-21', 'TRANSFER FROM CHK');
  await svc.applyMatchAction(w.userId, ds.id, { action: 'transfer', partnerId: cs.id });
  const mark = async (desc: string, kind: string, matchedBy: string, note: string | null = null, cents = -1400) => {
    const t = await w.mk(w.checking.id, cents, '2027-02-22', desc);
    await prisma.bankMatch.create({ data: { userId: w.userId, txnId: t.id, kind, refId: 0, amountCents: Math.abs(cents), matchedBy, note } });
    return t;
  };
  const personal = await mark('ONLINE PMTS', 'personal', 'user');
  const ruled = await mark('ONLINE PMTS', 'cost', 'rule:7');
  const ignored = await mark('ONLINE PMTS', 'ignore', 'user');
  await mark('ONLINE PMTS', 'personal', 'auto:precedent');
  await mark('ONLINE PMTS', 'transfer', 'auto:card_payment');
  await mark('ONLINE PMTS', 'ignore', 'user', 'duplicate');
  await mark('ONLINE PMTS', 'ignore', 'dedupe', 'duplicate of #1');
  await mark('ONLINE PMTS', 'personal', 'user', null, 1400); // a credit
  const got = (await loadDebitLinks(w.userId)).map(l => [l.debitId, l.kind, l.toAccountId, l.creditDesc, l.byHand]);
  assert.deepEqual(got, [
    [toCard.d0.id, 'transfer', w.acct.id, 'PAYMENT THANK YOU', true],
    [cp.id, 'card_payment', w.acct.id, '', true],
    [ds.id, 'transfer', savings.id, 'TRANSFER FROM CHK', true],
    [personal.id, 'personal', null, '', true],
    [ruled.id, 'cost', null, '', false],
    [ignored.id, 'ignore', null, '', true],
  ]);
});

test('round 12: a debit naming another tracked card\'s number is never Personal by precedent (B1), also with a learned card (B1b)', async () => {
  const w = await payWorld('r12b1');
  await prisma.creditCard.create({ data: { userId: w.userId, name: 'Freedom', last4: '5555' } }); // tracked, no account
  for (const day of ['2027-01-05', '2027-02-05']) {
    const p = await w.mk(w.checking.id, -30000, day, 'TEST AUTOPAY 7777');
    await svc.applyMatchAction(w.userId, p.id, { action: 'personal' });
  }
  const d = await w.mk(w.checking.id, -30000, '2027-03-05', 'TEST AUTOPAY 5555');
  const control = await w.mk(w.checking.id, -30000, '2027-03-06', 'TEST AUTOPAY 7777');
  await svc.runMatching(w.userId);
  assert.deepEqual(await w.links(d.id), []);
  assert.notEqual((await w.state(d.id))[0][0], 'matched');
  assert.deepEqual(await w.links(control.id), [['personal', 0, 'auto:precedent']]); // the same text with an untracked number still links
  // B1b: another bank account taught the card's second number (Savings 8888 -> this card)
  const w2 = await payWorld('r12b1b');
  await prisma.creditCard.create({ data: { userId: w2.userId, name: 'Freedom', last4: '5555' } });
  const savings = await prisma.bankAccount.create({ data: { userId: w2.userId, provider: 'ofx', providerAccountId: 'ofx:r12b1b-sav', name: 'Savings', last4: '8888' } });
  const d0 = await w2.mk(savings.id, -10000, '2027-01-10', 'ISSUER AUTOPAY 4444');
  const c0 = await w2.mk(w2.acct.id, 10000, '2027-01-11', 'PAYMENT THANK YOU');
  await svc.applyMatchAction(w2.userId, d0.id, { action: 'transfer', partnerId: c0.id });
  for (const day of ['2027-01-05', '2027-02-05']) {
    const p = await w2.mk(w2.checking.id, -30000, day, 'ISSUER AUTOPAY 7777');
    await svc.applyMatchAction(w2.userId, p.id, { action: 'personal' });
  }
  const e = await w2.mk(w2.checking.id, -30000, '2027-03-05', 'ISSUER AUTOPAY 5555');
  await svc.runMatching(w2.userId);
  assert.deepEqual(await w2.links(e.id), []);
});

test('round 12: undoing a hand card payment marks no unrelated credit of the same amount (B2)', async () => {
  const w = await payWorld('r12b2');
  const d = await w.mk(w.checking.id, -30000, '2027-02-05', 'SAMPLE BANK ONLINE PMT');
  const refund = await w.mk(w.acct.id, 30000, '2027-02-07', 'ACME STORE REFUND');
  const pay = await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
  await svc.applyMatchAction(w.userId, d.id, { action: 'card_payment', cardAccountId: w.acct.id });
  await svc.applyMatchAction(w.userId, d.id, { action: 'reset' });
  assert.deepEqual((await w.state(refund.id, pay.id)).map(s => s[1]), [false, true]); // the card's payment credit stays marked, the refund does not
  await prisma.matchRule.create({ data: { userId: w.userId, pattern: 'ACME STORE REFUND', action: 'personal' } });
  await svc.runMatching(w.userId);
  assert.deepEqual((await w.links(refund.id)).map(l => l[0]), ['personal']);
});

test('round 12: a debit with another tracked card\'s number inside a long reference stays a suggestion, never an auto link (M2c)', async () => {
  for (const [i, text] of ['ONLINE PAYMENT 12345555-01 TO CARD 4242', 'ONLINE PAYMENT 5555-01 TO CARD 4242', 'ONLINE PAYMENT 12345555 01 TO CARD 4242'].entries()) {
    const w = await payWorld(`r12m2c${i}`);
    await prisma.creditCard.create({ data: { userId: w.userId, name: 'Freedom', last4: '5555' } });
    const d = await w.mk(w.checking.id, -30000, '2027-02-05', text);
    await w.mk(w.acct.id, 30000, '2027-02-06', 'PAYMENT THANK YOU');
    await svc.runMatching(w.userId);
    assert.deepEqual(await w.links(d.id), [], text);
    assert.equal((await w.state(d.id))[0][0], 'suggested', text);
  }
});

test('a Costco warehouse charge that is the only fit for its receipt links with autoMatch on, once the trip is 3 days past', async () => {
  const day = (ago: number) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  for (const [name, auto, ago, amounts, want] of [
    ['whok', 'true', 10, [-22628], 'matched'], ['whoff', 'false', 10, [-22628], 'suggested'],
    ['whnew', 'true', 1, [-22628], 'suggested'], ['whtwo', 'true', 10, [-22628, -30000], 'suggested'],
  ] as [string, string, number, number[], string][]) {
    const w = await world(name);
    await upsertSetting(w.userId, 'accounting.autoMatch', auto);
    const trip = day(ago + 1), num = `210999012${name === 'whok' ? '0345' : '0346'}${trip.slice(2).replaceAll('-', '')}1405`;
    const o = await w.order(num, { platform: 'Costco', orderDate: new Date(`${trip}T20:00:00Z`), cost: 159.98, subtotalAmount: null, taxAmount: null });
    const t = await w.row(amounts[0], day(ago), 'COSTCO WHSE #0999');
    for (const a of amounts.slice(1)) await w.row(a, day(ago), 'COSTCO WHSE #0999');
    await svc.runMatching(w.userId);
    assert.equal((await prisma.bankTransaction.findUniqueOrThrow({ where: { id: t.id } })).matchStatus, want, name);
    const links = (await prisma.bankMatch.findMany({ where: { txnId: t.id }, orderBy: { id: 'asc' } })).map(l => [l.kind, l.refId, l.amountCents, l.matchedBy]);
    assert.deepEqual(links.filter(l => l[0] === 'order_charge'), want === 'matched' ? [['order_charge', o.id, 15998, 'auto:warehouse_trip']] : [], name);
    assert.equal(links.reduce((s, l) => s + Math.abs(l[2] as number), 0), want === 'matched' ? 22628 : 0, name);
  }
});
