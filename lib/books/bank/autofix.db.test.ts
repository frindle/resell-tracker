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

const { prisma } = await import('../../db.ts');
const svc = await import('./service.ts');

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
