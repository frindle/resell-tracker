// A category chosen in the budget also marks the charge in Books, against a real SQLite file. All data is made up.
// Run with `npm run test:budget-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'budget-to-books-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32); // made-up 64-hex key
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('../db.ts');
const { listTxns, getMonthPayload } = await import('./monthService.ts');
const { setPrefs } = await import('./prefs.ts');
const { loadSlices } = await import('./load.ts');
const { assignAndPlace, undoAssignAndPlace } = await import('./toBooks.ts');
const { applyStoreRules } = await import('./applyRules.ts');
const { applyMatchAction, markPersonal, postDarkbloomCost } = await import('../books/bank/service.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

let n = 0;
const user = async () => {
  const id = (await prisma.user.create({ data: { name: `user${n++}` } })).id;
  await upsertSetting(id, 'budget.enabled', 'true');
  return id;
};
const account = (userId: number) => prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: `p${n++}`, name: `Test Account ${n}`, kind: 'bank' } });
const txn = (userId: number, bankAccountId: number, postedDate: string, amountCents: number, description = 'ACME CAFE 1234') =>
  prisma.bankTransaction.create({ data: { userId, bankAccountId, providerTxnId: `t${n++}`, postedDate, amountCents, description, source: 'ofx' } });
const category = (userId: number, name: string, kind = 'spending') => prisma.budgetCategory.create({ data: { userId, groupName: 'Test', name, kind } });

// A bank account the books track, so a Darkbloom mark is accepted on it.
const mapped = async (u: number) => {
  const la = await prisma.ledgerAccount.create({ data: { userId: u, code: `t${n++}`, name: 'Test bank', type: 'asset' } });
  return prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `p${n++}`, name: 'Test Bank', kind: 'bank', ledgerAccountId: la.id } });
};
const links = async (txnId: number) => (await prisma.bankMatch.findMany({ where: { txnId } })).map(l => l.kind);
const setup = async () => {
  const u = await user(), a = await mapped(u);
  await upsertSetting(u, 'accounting.enabled', 'true');
  const cats = { pets: await category(u, 'Pets'), transfer: await category(u, 'Transfer', 'excluded'), buy: await category(u, 'AI purchases', 'excluded'), pay: await category(u, 'AI payments', 'excluded') };
  return { u, a, ...cats };
};
const all = (u: number) => listTxns(u, { month: '2026-12', hidden: true });

test('a charge Books has not placed is listed but not counted, until a category marks it personal there', async () => {
  const { u, a, pets, transfer } = await setup();
  const x = await txn(u, a.id, '2026-12-09', -5000), same = await txn(u, a.id, '2026-12-10', -700);
  assert.deepEqual((await all(u)).map(r => [r.txnId, r.open]), [[same.id, true], [x.id, true]]);
  assert.equal((await getMonthPayload(u, '2026-12')).spendCents, 0);

  const r = await assignAndPlace(u, { txnIds: [x.id], key: (await all(u))[1].key, categoryId: pets.id, always: true });
  assert.deepEqual([r.changed, r.books.personal, await links(x.id), await links(same.id)], [1, 1, ['personal'], []], 'the store rule leaves other unplaced charges alone');
  assert.equal((await getMonthPayload(u, '2026-12')).spendCents, 5000);
  await undoAssignAndPlace(u, r.undo);
  assert.deepEqual([await links(x.id), (await getMonthPayload(u, '2026-12')).spendCents], [[], 0]);

  const t = await assignAndPlace(u, { txnIds: [x.id], categoryId: transfer.id });
  assert.deepEqual([t.books.personal, t.books.note, await links(x.id)], [0, 'Books still needs its match.', []]);
});

test('AI payments on money in is a payout in Books, and undo puts a personal one back', async () => {
  const { u, a, pay } = await setup();
  const x = await txn(u, a.id, '2026-12-09', 9000), own = await txn(u, a.id, '2026-12-10', 4000);
  await markPersonal(u, [own.id]);
  const r = await assignAndPlace(u, { txnIds: [x.id, own.id], categoryId: pay.id });
  assert.deepEqual([r.books.payouts, await links(x.id), await links(own.id)], [2, ['darkbloom'], ['darkbloom']]);
  await undoAssignAndPlace(u, r.undo);
  assert.deepEqual([await links(x.id), await links(own.id)], [[], ['personal']]);

  const off = await account(u), y = await txn(u, off.id, '2026-12-11', 800);
  const no = await assignAndPlace(u, { txnIds: [y.id], categoryId: pay.id });
  assert.match(no.books.note!, /not in your books/);
  assert.deepEqual([no.changed, no.books.payouts, await links(y.id)], [1, 0, []], 'the budget label stands');
});

test('an AI purchase asks for what Books needs, and Books then replaces the personal mark', async () => {
  const { u, a, buy } = await setup();
  const x = await txn(u, a.id, '2026-12-09', -5000), y = await txn(u, a.id, '2026-12-10', -700);
  await markPersonal(u, [x.id]);
  const r = await assignAndPlace(u, { txnIds: [x.id], categoryId: buy.id });
  assert.deepEqual(r.books.ask, { txnId: x.id, postedDate: '2026-12-09', amountCents: -5000, orderId: null, personal: true });
  const two = await assignAndPlace(u, { txnIds: [x.id, y.id], categoryId: buy.id });
  assert.match(two.books.note!, /one charge at a time/);

  const entry = { id: 7, date: '2026-12-09', amount_cents: 5000 };
  const ledger = { url: 'https://ledger.example.test', token: 'fake', fetch: async () => ({ status: 200, ok: true, text: async () => JSON.stringify({ entries: [entry] }) }), files: { read: async () => null, write: async () => undefined } };
  await postDarkbloomCost(u, x.id, { mode: 'link', entryId: 7 }, ledger as never);
  assert.deepEqual(await links(x.id), ['darkbloom_cost']);
  assert.deepEqual((await all(u)).find(t => t.txnId === x.id)?.inBooks, true);
});

test('the part of a charge that Books gives to an order is shown', async () => {
  const { u, a } = await setup();
  const x = await txn(u, a.id, '2026-12-09', -5000);
  for (const [kind, refId, amountCents] of [['order_charge', 1, 4000], ['personal', 0, 1000]] as const) await prisma.bankMatch.create({ data: { userId: u, txnId: x.id, kind, refId, amountCents } });
  await prisma.bankTransaction.update({ where: { id: x.id }, data: { matchStatus: 'matched' } });
  assert.deepEqual((await all(u)).map(r => [r.countedCents, r.businessCents]), [[-1000, 4000]]);
});

test('what Books matched to orders, payouts and transfers is listed as not counted, and only changed there', async () => {
  const { u, a, pets, transfer } = await setup();
  await prisma.budgetCategory.update({ where: { id: transfer.id }, data: { aliases: '["transfers"]' } });
  const sell = await category(u, 'Reselling payment', 'excluded'), buy = await category(u, 'Reselling purchase', 'excluded');
  const order = (itemDescription: string) => prisma.order.create({ data: { userId: u, platform: 'Made Up Shop', orderNumber: `M${n++}`, orderDate: new Date('2026-12-01T20:00:00Z'), cost: 60, itemDescription } });
  const o1 = await order('Made up lamp'), o2 = await order('Made up chair');
  const mark = async (cents: number, links: [string, number, number][], matchStatus = 'matched') => {
    const t = await txn(u, a.id, '2026-12-09', cents);
    for (const [kind, refId, amountCents] of links) await prisma.bankMatch.create({ data: { userId: u, txnId: t.id, kind, refId, amountCents } });
    await prisma.bankTransaction.update({ where: { id: t.id }, data: { matchStatus } });
    return t.id;
  };
  const payout = await mark(12000, [['payout', o1.id, 7000], ['payout', o2.id, 4800], ['payout_bonus', o2.id, 200]]), charge = await mark(-6000, [['order_charge', o1.id, 6000]]);
  const move = await mark(-900, [['transfer', 1, 900]]), dupe = await mark(-900, [['ignore', 0, 900]], 'ignored');
  const rows = new Map((await all(u)).map(r => [r.txnId, r]));
  assert.deepEqual([payout, charge, move].map(id => [rows.get(id)!.parts[0].categoryId, rows.get(id)!.countedCents, rows.get(id)!.items, rows.get(id)!.inBooks]), [
    [sell.id, 12000, 'Made up lamp, Made up chair', true], [buy.id, -6000, 'Made up lamp', true], [transfer.id, -900, null, true]]);
  assert.equal(rows.has(dupe), false);
  const m = await getMonthPayload(u, '2026-12');
  assert.deepEqual([m.spendCents, m.unreviewed], [0, 0]);
  await assert.rejects(assignAndPlace(u, { txnIds: [payout], categoryId: pets.id }), /Change it there/);
  assert.deepEqual((await loadSlices(u, { history: true })).rows, [], 'bills, alerts and the forecast read them as before');
});

test('two parts in one category count in their own months, and undo puts them together again', async () => {
  const { u, a, pets } = await setup();
  const x = await txn(u, a.id, '2026-12-09', -10875);
  const r = await assignAndPlace(u, { txnIds: [x.id], categoryId: null, parts: [{ categoryId: pets.id, amountCents: 7725 }, { categoryId: pets.id, amountCents: 3150, date: '2026-11-20' }] });
  const spent = async (m: string) => (await getMonthPayload(u, m)).spendCents;
  assert.deepEqual([await spent('2026-12'), await spent('2026-11')], [7725, 3150]);
  const parts = async (m: string) => (await listTxns(u, { month: m, hidden: true })).map(t => t.parts.map(p => [p.cents, p.date]));
  const both = [[-7725, '2026-12-09'], [-3150, '2026-11-20']];
  assert.deepEqual([await parts('2026-12'), await parts('2026-11')], [[both], [both]], 'either month lists the whole split');
  await setPrefs(u, { start: '2026-12-01' });
  assert.deepEqual([await spent('2026-12'), await spent('2026-11')], [7725, 0], 'a part before the first day is not counted');
  await assert.rejects(assignAndPlace(u, { txnIds: [x.id], categoryId: null, parts: [{ categoryId: pets.id, amountCents: 7725, date: '2026-11-02' }, { categoryId: pets.id, amountCents: null, date: '2026-11-20' }] }), /one part has to count/);
  await assert.rejects(assignAndPlace(u, { txnIds: [x.id], categoryId: null, parts: [{ categoryId: pets.id, amountCents: 7725, date: '2026-13-02' }, { categoryId: pets.id, amountCents: null }] }), /date is not valid/);
  await undoAssignAndPlace(u, r.undo);
  assert.deepEqual(await parts('2026-12'), [[[-10875, '2026-12-09']]]);
});

test('card payments Books has not placed are labelled after a sync and stop waiting for a category', async () => {
  const { u, a } = await setup();
  const payments = await category(u, 'Card payments', 'excluded');
  const card = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `p${n++}`, name: 'Test Card', kind: 'credit' } });
  const suggest = (id: number, s: object) => prisma.bankTransaction.update({ where: { id }, data: { matchStatus: 'suggested', suggestion: JSON.stringify(s) } });
  const out = await txn(u, a.id, '2026-12-28', -350000, 'ACH ACME BANK'), inn = await txn(u, card.id, '2026-12-28', 350000, 'ONLINE PAYMENT CONF#ab1');
  await suggest(out.id, { kind: 'transfer', txnId: inn.id }); await suggest(inn.id, { kind: 'transfer', txnId: out.id });
  const lone = await txn(u, a.id, '2026-12-29', -105600, 'ACME CARD PMT'); await suggest(lone.id, { kind: 'card_payment', accountId: card.id });
  const vet = await txn(u, a.id, '2026-12-29', -65352, 'ACME VET'), friend = await txn(u, card.id, '2026-12-29', 65352, 'ACME VET REFUND');
  assert.equal((await getMonthPayload(u, '2026-12')).unreviewed, 5);

  assert.deepEqual(await applyStoreRules(u), { assigned: 3 });
  const cat = new Map((await all(u)).map(r => [r.txnId, r.parts[0].categoryId]));
  assert.deepEqual([out, inn, lone, vet, friend].map(t => cat.get(t.id)), [payments.id, payments.id, payments.id, null, null]);
  const m = await getMonthPayload(u, '2026-12');
  assert.deepEqual([m.unreviewed, m.spendCents, await links(out.id)], [2, 0, []], 'Books still asks for its own match');
});

test('a transfer Books matched to a credit card shows as a card payment, and trying to change it says why it stays', async () => {
  const { u, a, pets } = await setup();
  const payments = await category(u, 'Card payments', 'excluded'), moves = await category(u, 'Transfers', 'excluded');
  const other = await account(u), card = await prisma.bankAccount.create({ data: { userId: u, provider: 'ofx', providerAccountId: `p${n++}`, name: 'Test Card', kind: 'credit' } });
  const pair = async (to: number, cents: number) => {
    const x = await txn(u, a.id, '2026-12-28', -cents, 'ACH OUT'), y = await txn(u, to, '2026-12-28', cents, 'RECEIVED');
    await prisma.bankMatch.createMany({ data: [{ userId: u, txnId: x.id, kind: 'transfer', refId: y.id, amountCents: cents }, { userId: u, txnId: y.id, kind: 'transfer', refId: x.id, amountCents: cents }] });
    return [x.id, y.id];
  };
  const paid = await pair(card.id, 350000), moved = await pair(other.id, 20000), vet = await txn(u, a.id, '2026-12-29', -65352, 'ACME VET');
  const cat = new Map((await all(u)).map(r => [r.txnId, r.parts[0].categoryId]));
  assert.deepEqual([...paid, ...moved].map(id => cat.get(id)), [payments.id, payments.id, moves.id, moves.id]);

  await assert.rejects(assignAndPlace(u, { txnIds: paid, categoryId: pets.id }), /Books already sorts these charges/);
  const r = await assignAndPlace(u, { txnIds: [...paid, vet.id], categoryId: pets.id });
  assert.deepEqual([r.changed, r.fromBooks, r.skipped], [1, 2, 0]);
});

test('a charge Books matched can be changed in the budget: the label alone for transfers, the match too for anything else, and undo puts it back', async () => {
  const { u, a, pets } = await setup();
  const payments = await category(u, 'Card payments', 'excluded'), moves = await category(u, 'Transfers', 'excluded'), buy = await category(u, 'Reselling purchase', 'excluded');
  const other = await account(u);
  const pair = async (cents: number) => {
    const x = await txn(u, a.id, '2026-12-28', -cents, 'ACH OUT'), y = await txn(u, other.id, '2026-12-28', cents, 'RECEIVED');
    await prisma.bankMatch.createMany({ data: [{ userId: u, txnId: x.id, kind: 'transfer', refId: y.id, amountCents: cents }, { userId: u, txnId: y.id, kind: 'transfer', refId: x.id, amountCents: cents }] });
    await prisma.bankTransaction.updateMany({ where: { id: { in: [x.id, y.id] } }, data: { matchStatus: 'matched' } });
    return [x.id, y.id];
  };
  const cat = async (id: number) => (await all(u)).find(r => r.txnId === id)!.parts[0].categoryId;
  const [p1, p2] = await pair(20000), [q1, q2] = await pair(31000);

  const label = await assignAndPlace(u, { txnIds: [p1, p2, q1], categoryId: payments.id });
  assert.deepEqual([label.changed, label.fromBooks, label.books.note, await cat(p1), await cat(p2), await cat(q2)], [3, 0, null, payments.id, payments.id, moves.id]);
  assert.deepEqual([await links(p1), await links(p2)], [['transfer'], ['transfer']], 'the match in Books stands');
  await undoAssignAndPlace(u, label.undo);
  assert.equal(await cat(p1), moves.id);

  const mine = await assignAndPlace(u, { txnIds: [p1], categoryId: pets.id });
  assert.match(mine.books.note!, /no longer has it as a transfer/);
  assert.deepEqual([await links(p1), await links(p2), (await getMonthPayload(u, '2026-12')).spendCents], [['personal'], [], 20000]);
  await undoAssignAndPlace(u, mine.undo);
  assert.deepEqual([await links(p1), await links(p2), await cat(p1), (await getMonthPayload(u, '2026-12')).spendCents], [['transfer'], ['transfer'], moves.id, 0]);

  const o = await prisma.order.create({ data: { userId: u, platform: 'Made Up Shop', orderNumber: `M${n++}`, orderDate: new Date('2026-12-01T20:00:00Z'), cost: 60, itemDescription: 'Made up lamp' } });
  const charge = (await txn(u, a.id, '2026-12-09', -6000)).id;
  await applyMatchAction(u, charge, { action: 'link', orderId: o.id });
  assert.equal(await cat(charge), buy.id);
  const own = await assignAndPlace(u, { txnIds: [charge], categoryId: pets.id });
  assert.deepEqual([await links(charge), await cat(charge)], [['personal'], pets.id]);
  const sold = await assignAndPlace(u, { txnIds: [charge], categoryId: buy.id });
  assert.deepEqual([await links(charge), await cat(charge)], [[], buy.id], 'Books asks for its order again');
  await undoAssignAndPlace(u, sold.undo);
  assert.deepEqual([await links(charge), await cat(charge)], [['personal'], pets.id]);
  await undoAssignAndPlace(u, own.undo);
  assert.deepEqual([await links(charge), await cat(charge)], [['order_charge'], buy.id]);

  const bulk = await assignAndPlace(u, { txnIds: [charge, (await txn(u, a.id, '2026-12-10', -700)).id], categoryId: pets.id });
  assert.deepEqual([bulk.changed, bulk.fromBooks, await links(charge)], [1, 1, ['order_charge']], 'several at once never lose a match');
});
