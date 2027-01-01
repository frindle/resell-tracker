// "Ready to start for real?", start clean and the opening tie-out, against a real SQLite file. Run with `npm run test:books-db`.
// All data is made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'start-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../../db.ts');
const { applyOpening, reconcileInner, seedChart } = await import('../service.ts');
const { EMPTY_OPENING } = await import('../opening.ts');
const { PrismaStore } = await import('../prismaStore.ts');
const { postEntry } = await import('../ledger.ts');
const { startCheck, startClean, makeBackup, CONFIRM_TEXT } = await import('./service.ts');
const { setMark, loadMarks } = await import('./marks.ts');
const { openingTieOut, saveTieInput, confirmOpening, unconfirmOpening } = await import('./tieoutService.ts');
const { confirmedOpening } = await import('./confirm.ts');
const { takeSnapshot, addItem } = await import('../yearEnd/service.ts');
const { syncTally } = await import('../tally.ts');
const { dumpDb } = await import('../testsupport/dumpDb.ts');

const at = (d: string) => new Date(`${d}T20:00:00Z`);
type Seeded = { userId: number; card: number; bank: number; loan: number; orders: Record<string, number>; feed: number };
let group = 0, n = 0;

/** The same real world for every user: orders, a card, a bank account, costs. */
async function seed(name: string): Promise<Seeded> {
  const userId = (await prisma.user.create({ data: { name } })).id;
  const card = (await prisma.creditCard.create({ data: { userId, name: 'Test Card' } })).id;
  const loan = (await prisma.loan.create({ data: { userId, kind: 'line', name: 'Credit line' } })).id;
  await seedChart(new PrismaStore(), userId);
  const bank = (await prisma.ledgerAccount.create({ data: { userId, code: '1000', name: 'Checking', type: 'asset', business: 'shared' } })).id;
  const orders: Record<string, number> = {};
  const mk = async (key: string, data: object) => { orders[key] = (await prisma.order.create({ data: { userId, platform: 'Acme', orderDate: at('2026-09-05'), cost: 100, cardId: card, ...data } })).id; };
  await mk('held', { cashbackAmount: 4 });
  await mk('sold', { salePrice: 120, buyerId: group });
  await mk('paid', { salePrice: 130, buyerId: group, bgPaidAmount: 130, salePriceSynced: true });
  await mk('later', { orderDate: at('2026-12-20'), cost: 50 });
  await mk('late', { orderDate: at('2026-11-05'), cost: 80 });
  await mk('gift', { platform: 'CardCenter', cost: 90 });
  await prisma.giftCard.create({ data: { orderId: orders.gift, merchant: 'Shop', value: 100, cardNumber: `n${n++}` } });
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: 'Checking feed', kind: 'bank', ledgerAccountId: bank } });
  await prisma.statementBalance.create({ data: { bankAccountId: acct.id, date: '2026-12-31', balanceCents: 250000, source: 'simplefin' } });
  await prisma.orderCommission.create({ data: { userId, orderId: orders.sold, amountCents: 500, payee: 'Pat Example', date: '2026-11-02' } });
  return { userId, card, bank, loan, orders, feed: acct.id };
}

const ledger = (userId: number) => prisma.journalEntry.findMany({ where: { userId }, include: { lines: { include: { account: true } } }, orderBy: { id: 'asc' } });
const reconcile = async (s: Seeded, day: string) => { const r = await reconcileInner(s.userId, at(day)); for (const x of Object.values(r)) assert.deepEqual(x.errors, []); };

/** A real cost of 2026: the opening balance covers it, so it must not post. */
const keptCost = (s: Seeded) => prisma.costEntry.create({ data: { userId: s.userId, business: 'resell', date: '2026-10-11', amountCents: 3300, category: 'supplies', paidFromAccountId: s.bank } });

/** A trial with made-up figures, through the app's own code: two openings (October, then January), costs, stamps, locks, a Darkbloom month. */
async function runTrial(s: Seeded) {
  const { userId } = s;
  await upsertSetting(userId, 'accounting.goLive', '2026-10-01');
  const cost = await prisma.costEntry.create({ data: { userId, business: 'resell', date: '2026-10-10', amountCents: 7777, category: 'supplies', paidFromAccountId: s.bank, vendor: 'Made up vendor' } });
  await keptCost(s);
  await applyOpening(userId, { ...EMPTY_OPENING, banks: [{ accountId: s.bank, cents: 999900 }], cards: [{ cardId: s.card, cents: 12300 }] }, at('2026-10-02'));
  await reconcile(s, '2026-10-15');
  await syncTally(new PrismaStore(), { get: async () => null, save: async (u, r) => { await prisma.darkbloomTally.create({ data: { userId: u, ...r } }); } }, userId, {
    baseUrl: 'http://ledger.invalid', goLive: '2026-10-01', now: at('2026-11-03'),
    fetchFn: (async (u: string) => Response.json(String(u).endsWith('/months') ? { months: [{ month: '2026-10', final: true, hash: 'h' }] } : { month: '2026-10', final: true, hash: 'h', machines: [{ machine_id: 'm1', earnings_cents: 4242 }] })) as typeof fetch,
  });
  // A sale seen during the trial and withdrawn later: the entry is reversed on another day than its own.
  await prisma.order.update({ where: { id: s.orders.later }, data: { salePrice: 70 } });
  await reconcile(s, '2026-12-21');
  await prisma.order.update({ where: { id: s.orders.later }, data: { salePrice: null } });
  await reconcile(s, '2026-12-23');
  await prisma.periodLock.create({ data: { userId, month: '2026-10' } });
  // Go-live moved to January while the made-up opening stayed: every later event of an old order is stamped 2027-01-01.
  await upsertSetting(userId, 'accounting.goLive', '2027-01-01');
  await applyOpening(userId, { ...EMPTY_OPENING, banks: [{ accountId: s.bank, cents: 888800 }] }, at('2026-12-24'));
  await prisma.order.update({ where: { id: s.orders.gift }, data: { salePrice: 95 } });
  await prisma.order.update({ where: { id: s.orders.late }, data: { salePrice: 88, buyerId: group } });
  await prisma.giftCard.updateMany({ where: { orderId: s.orders.gift }, data: { ccSubmittedAt: at('2026-12-24') } });
  await reconcile(s, '2026-12-25');
  // An entry made by hand is never reversed by the reconciler.
  await postEntry(new PrismaStore(), userId, { date: '2026-11-11', memo: 'Write off', source: 'manual', sourceKey: 'closed:1', contentHash: 'x', lines: [{ account: s.bank, amountCents: -111 }, { account: 'exp_other', amountCents: 111 }] });
  await prisma.costEntry.update({ where: { id: cost.id }, data: { voidedAt: at('2026-12-26') } });
}
/** The parts of the trial that changed real orders, done to the user who had no trial too. */
async function sameWorld(s: Seeded) {
  await keptCost(s);
  await prisma.order.update({ where: { id: s.orders.gift }, data: { salePrice: 95 } });
  await prisma.order.update({ where: { id: s.orders.late }, data: { salePrice: 88, buyerId: group } });
  await prisma.giftCard.updateMany({ where: { orderId: s.orders.gift }, data: { ccSubmittedAt: at('2026-12-24') } });
  await prisma.costEntry.create({ data: { userId: s.userId, business: 'resell', date: '2026-10-10', amountCents: 7777, category: 'supplies', paidFromAccountId: s.bank, vendor: 'Made up vendor', voidedAt: at('2026-12-26') } });
}
/** The real start, then a month of real life. */
async function realStart(s: Seeded) {
  await applyOpening(s.userId, { ...EMPTY_OPENING, banks: [{ accountId: s.bank, cents: 250000 }], cards: [{ cardId: s.card, cents: 45600 }], loans: [{ loanId: s.loan, cents: 100000 }] }, at('2027-01-02'));
  await reconcile(s, '2027-01-02');
  await prisma.order.update({ where: { id: s.orders.held }, data: { salePrice: 111, buyerId: group } });
  await prisma.order.update({ where: { id: s.orders.sold }, data: { bgPaidAmount: 120, salePriceSynced: true } });
  await prisma.order.create({ data: { userId: s.userId, platform: 'Acme', orderDate: at('2027-01-05'), cost: 60, cardId: s.card, salePrice: 75, buyerId: group } });
  await prisma.costEntry.create({ data: { userId: s.userId, business: 'resell', date: '2027-01-06', amountCents: 1500, category: 'supplies', paidFromAccountId: s.bank } });
  await reconcile(s, '2027-01-10');
}
/** The ledger with this user's own ids taken out, so two users can be compared. */
async function shape(s: Seeded, liveOnly: boolean) {
  const orders = (await prisma.order.findMany({ where: { userId: s.userId }, orderBy: { id: 'asc' }, select: { id: true } })).map(o => o.id);
  const es = (await ledger(s.userId)).filter(e => !liveOnly || (e.source !== 'reversal' && !e.reversedAt));
  return es.map(e => ({ date: e.date, source: e.source, lines: e.lines.map(l => [l.account.name, l.account.type, l.amountCents, l.orderId == null ? null : orders.indexOf(l.orderId), l.business]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
/** Account balance on every day something moved, zero balances left out. */
async function balances(s: Seeded) {
  const days = new Map<string, Map<string, number>>();
  for (const e of await ledger(s.userId)) for (const l of e.lines) {
    const d = days.get(e.date) ?? days.set(e.date, new Map()).get(e.date)!;
    d.set(l.account.name, (d.get(l.account.name) ?? 0) + l.amountCents);
  }
  return [...days].map(([d, m]) => [d, [...m].filter(([, c]) => c !== 0).sort()] as const).filter(([, m]) => m.length).sort((a, b) => a[0].localeCompare(b[0]));
}

let trial: Seeded, fresh: Seeded, bystander: Seeded, dirty: Seeded;
before(async () => {
  group = (await prisma.buyer.create({ data: { name: 'Group Alpha' } })).id;
  trial = await seed('trial'); fresh = await seed('fresh'); bystander = await seed('bystander'); dirty = await seed('dirty');
  await runTrial(trial); await runTrial(bystander); await runTrial(dirty);
  await sameWorld(fresh);
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

const clean = async (s: Seeded) => startClean(s.userId, { backupId: (await makeBackup(s.userId)).id, confirm: CONFIRM_TEXT }, at('2026-12-28'));

test('the check lists what the trial left, writes nothing, and a user without a trial is ready', async () => {
  const db = await dumpDb(prisma);
  const c = await startCheck(trial.userId, at('2026-12-26'));
  assert.deepEqual(await dumpDb(prisma), db);
  assert.equal(c.ready, false);
  assert.equal(c.opening.length, 1);
  assert.equal(c.openingInput?.banks[0].cents, 888800);
  assert.ok(c.early.some(e => e.source === 'manual') && c.early.some(e => e.source === 'darkbloom'));
  assert.deepEqual(c.costsPostedEarly.map(e => e.lines.find(l => l.cents > 0)?.cents).sort(), [3300, 7777], 'costs dated before go-live that the trial posted');
  assert.ok(c.stamps.placeholder > 0 && c.stamps.inferred > 0);
  assert.ok(c.strayDays > 0);
  assert.deepEqual(c.locks, ['2026-10']); assert.deepEqual(c.tally, ['2026-10']);
  assert.ok(c.sources.every(s => s.mark === null), 'the app never guesses which rows are made up');
  assert.equal((await startCheck(fresh.userId, at('2026-12-26'))).ready, true);
});

test('start clean is refused without a current backup of this user and the typed words', async () => {
  const b = await makeBackup(trial.userId), theirs = await makeBackup(bystander.userId);
  assert.ok(JSON.parse(b.body).records.entries.length > 0);
  await assert.rejects(startClean(trial.userId, { backupId: b.id, confirm: 'yes' }), /type START CLEAN/);
  await assert.rejects(startClean(trial.userId, { confirm: CONFIRM_TEXT }), /backup first/);
  await assert.rejects(startClean(trial.userId, { backupId: theirs.id, confirm: CONFIRM_TEXT }), /backup first/, 'another user\'s backup does not count');
  await upsertSetting(trial.userId, 'accounting.goLive', '2026-10-02');
  await assert.rejects(startClean(trial.userId, { backupId: b.id, confirm: CONFIRM_TEXT }), /changed since/);
  await upsertSetting(trial.userId, 'accounting.goLive', '2027-01-01');
  await assert.rejects(prisma.booksBackup.delete({ where: { id: b.id } }));
});

test('after start clean and the real opening, the books equal those of a user who never ran a trial; other users are unchanged', async () => {
  const others = async () => JSON.stringify([await ledger(bystander.userId), await prisma.setting.findMany({ where: { userId: bystander.userId } }), await prisma.periodLock.findMany({ where: { userId: bystander.userId } }), await prisma.orderEventDate.findMany({ where: { orderId: { in: Object.values(bystander.orders) } }, orderBy: [{ orderId: 'asc' }, { event: 'asc' }] })]);
  const before = await others();
  const NOT_BOOKS = ['Order', 'GiftCard', 'OrderReturn', 'CostEntry', 'OrderCommission', 'BankAccount', 'BankTransaction', 'BankMatch', 'StatementBalance', 'CreditCard', 'Loan', 'BooksSourceMark'];
  const pick = async () => { const d = await dumpDb(prisma); return NOT_BOOKS.map(t => { assert.ok(t in d, t); return d[t]; }); };
  const sources = await pick();

  const r = await clean(trial);
  assert.deepEqual(r.proof, { accountsNotZero: 0, daysNotZero: 0, liveEntries: 0 });
  assert.ok(r.corrections > 0, 'reversals of the trial that sat on another day were cancelled too');
  assert.deepEqual(await balances(trial), [], 'nothing is left on any day');
  assert.deepEqual(await pick(), sources, 'orders, bank rows, cards, costs and commissions are untouched');
  assert.equal(await others(), before);
  const c = await startCheck(trial.userId, at('2026-12-28'));
  assert.deepEqual([c.ready, c.openingInput, c.goLive], [true, null, '2027-01-01'], c.problems.join(' '));

  await realStart(trial); await realStart(fresh);
  assert.deepEqual(await balances(trial), await balances(fresh));
  assert.deepEqual(await shape(trial, true), await shape(fresh, true));
  assert.equal(await others(), before);
});

test('without start clean the same trial does leak into the real books (this is what the button is for)', async () => {
  await realStart(dirty);
  assert.notDeepEqual(await balances(dirty), await balances(fresh));
  // An order sold in December counts as stock on hand, because the trial stamped its sale on 2027-01-01.
  const stockAtOpening = async (s: Seeded) => (await ledger(s.userId)).filter(e => e.source === 'opening' && !e.reversedAt).flatMap(e => e.lines).some(l => l.orderId === s.orders.late && l.account.systemKey === 'inventory_goods');
  assert.deepEqual([await stockAtOpening(dirty), await stockAtOpening(fresh)], [true, false]);
});

test('a clean start keeps the days the app really saw and drops the guessed ones', async () => {
  const u = await seed('stamps');
  await prisma.orderEventDate.createMany({ data: [
    { orderId: u.orders.sold, event: 'sold', date: '2026-10-20' }, { orderId: u.orders.paid, event: 'sold', date: '2026-12-31', inferred: true },
    { orderId: u.orders.paid, event: 'paid', date: '2027-01-01' }, { orderId: u.orders.held, event: 'sold', date: '2026-11-01' }, { orderId: u.orders.held, event: 'cb:0:400:0:0', date: '2026-12-31', inferred: true },
  ] });
  const r = await clean(u);
  assert.deepEqual([r.stampsKept, r.stampsCleared], [1, 4]);
  assert.deepEqual((await prisma.orderEventDate.findMany({ where: { orderId: { in: Object.values(u.orders) } } })).map(s => [s.orderId, s.event, s.date]), [[u.orders.sold, 'sold', '2026-10-20']]);
});

test('the tie-out compares each account with its real figure and explains Opening balance equity', async () => {
  const t = (await openingTieOut(fresh.userId))!;
  const row = (k: string, x = t) => x.rows.find(r => r.key === k)!;
  assert.deepEqual([row(String(fresh.bank)).openingCents, row(String(fresh.bank)).realCents, row(String(fresh.bank)).differenceCents], [250000, 250000, 0], 'the bank balance of Dec 31 is used by itself');
  assert.equal(row(`card:${fresh.card}`).realCents, null);
  assert.equal(t.rows.reduce((s, r) => s + r.openingCents, 0), t.equity.fromOpeningCents, 'the rows are the whole of the equity line');
  await prisma.journalEntry.update({ where: { id: t.entryId }, data: { createdAt: at('2026-12-30') } });
  await assert.rejects(confirmOpening(fresh.userId, { entryId: t.entryId }), /on or after 2027-01-01/, 'saved before go-live');
  await prisma.journalEntry.update({ where: { id: t.entryId }, data: { createdAt: at('2027-01-02') } });
  await assert.rejects(confirmOpening(fresh.userId, { entryId: t.entryId }), /not checked or not matching/);
  const groups = Object.fromEntries(t.rows.filter(r => r.section === 'group').map(r => [r.key, r.openingCents]));
  const [skip, ...found] = t.stock.map(s => s.orderId);
  await saveTieInput(fresh.userId, { actual: { ...groups, [`card:${fresh.card}`]: -45700, [`loan:${fresh.loan}`]: -100000, undeposited_payouts: 0 }, counted: found, extra: [{ label: 'Box on the shelf', cents: 1000 }] });
  const u = (await openingTieOut(fresh.userId))!;
  const missing = t.stock.find(s => s.orderId === skip)!.cents;
  assert.equal(row(`card:${fresh.card}`, u).differenceCents, 100);
  assert.equal(row('inventory', u).differenceCents, missing - 1000);
  assert.equal(u.equity.explainedCents + u.equity.differenceCents + u.equity.uncheckedCents, u.equity.fromOpeningCents);
  for (const bad of [{ actual: { nope: 1 } }, { actual: { [`card:${fresh.card}`]: 1.5 } }, { counted: [bystander.orders.held] }, { extra: [{ label: '', cents: 1 }] }]) await assert.rejects(saveTieInput(fresh.userId, bad));
  assert.equal((await openingTieOut(fresh.userId))!.complete, true);
  await assert.rejects(confirmOpening(fresh.userId, { entryId: t.entryId }), /not matching/);
  await confirmOpening(fresh.userId, { entryId: t.entryId, reason: 'One box sold in cash' });
  assert.equal((await startCheck(fresh.userId, at('2027-01-12'))).confirmed?.reason, 'One box sold in cash');
  await assert.rejects(clean(fresh), /confirmed as real/, 'confirmed books cannot be cleared by mistake');
  await applyOpening(fresh.userId, { ...EMPTY_OPENING, banks: [{ accountId: fresh.bank, cents: 1 }] }, at('2027-01-13'));
  assert.equal(await confirmedOpening(fresh.userId), null, 'other opening figures need a new confirmation');
  await unconfirmOpening(fresh.userId);
});

test('marks and tie-outs stay with their own user', async () => {
  await assert.rejects(setMark(trial.userId, 'bank', bystander.feed, 'made_up'), /not found/);
  await assert.rejects(setMark(trial.userId, 'card', bystander.card, 'real'), /not found/);
  await assert.rejects(setMark(trial.userId, 'loan', bystander.loan, 'real'), /not found/);
  await assert.rejects(setMark(trial.userId, 'nope', 1, 'real'), /unknown kind/);
  await setMark(trial.userId, 'bank', trial.feed, 'made_up');
  assert.equal((await loadMarks(bystander.userId)).madeUp('bank').size, 0);
  const text = JSON.stringify([await startCheck(trial.userId), await openingTieOut(trial.userId)]);
  for (const id of Object.values(bystander.orders)) assert.ok(!text.includes(`"orderId":${id},`));
  await setMark(trial.userId, 'bank', trial.feed, null);
});

test('rows marked made up are left out of the snapshot, and a figure typed there feeds the tie-out', async () => {
  const u = await seed('marked');
  await setMark(u.userId, 'bank', u.feed, 'made_up'); await setMark(u.userId, 'loan', u.loan, 'made_up');
  await setMark(u.userId, 'commission', (await prisma.orderCommission.findFirstOrThrow({ where: { userId: u.userId } })).id, 'made_up');
  const s = await takeSnapshot(u.userId, { now: at('2027-01-02'), asOf: '2026-12-31' });
  assert.ok('id' in s);
  const p = JSON.parse((await prisma.yearEndSnapshot.findUniqueOrThrow({ where: { id: s.id } })).payload);
  assert.deepEqual([p.balances.length, p.commissions.length, p.unread.some((x: { key: string }) => x.key === 'madeup')], [0, 0, true]);
  await addItem(u.userId, s.id, { key: `card:${u.card}`, label: 'Test Card', amountCents: -45600, date: '2026-12-31' });
  await applyOpening(u.userId, { ...EMPTY_OPENING, cards: [{ cardId: u.card, cents: 45600 }] }, at('2027-01-02'));
  assert.equal((await openingTieOut(u.userId))!.rows.find(r => r.key === `card:${u.card}`)!.differenceCents, 0);
});
