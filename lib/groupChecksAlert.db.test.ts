// DB-level test for the group-check push: a sync that did not mark orders paid never judges paid-vs-unpaid, one that did does,
// two alerts at once tell a finding once, and the digest's bank-audit count leaves the group checks out. Real SQLite file, made-up
// data only, Pushover stubbed at fetch. Run with `npm run test:books-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'groupalert-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma, upsertSetting } = await import('./db.ts');
const { alertGroupChecks } = await import('./groupChecksAlert.ts');
const { auditCountsFor, openFindings, dismissFinding } = await import('./books/bank/auditLoad.ts');
const { todayLA } = await import('./books/service.ts');
const { shiftDay } = await import('./laDay.ts');

let pushes: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  await new Promise(r => setTimeout(r, 5));
  pushes.push(String(init?.body ?? ''));
  return new Response('{}', { status: 200 });
}) as typeof fetch;
after(async () => { globalThis.fetch = realFetch; await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function seed(name: string) {
  const userId = (await prisma.user.create({ data: { name } })).id;
  await upsertSetting(userId, 'accounting.enabled', 'true');
  await upsertSetting(userId, 'accounting.goLive', '2000-01-01');
  await upsertSetting(userId, 'pushover_user_key', 'u-test');
  await upsertSetting(userId, 'pushover_app_token', 't-test');
  const order = await prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `${name}-1`, orderDate: new Date(), cost: 10, subtotalAmount: 10, taxAmount: 0, salePrice: 100 } });
  // BFMR stored a paid day naming this order; the tracker does not have it marked paid.
  await prisma.groupPayment.create({ data: { userId, group: 'bfmr', externalRef: `bfmr-${shiftDay(todayLA(), -1)}`, amountCents: 10000, paidDate: shiftDay(todayLA(), -1), orders: { create: [{ orderId: order.id, amountCents: 10000 }] } } });
  return { userId, order };
}

test('a reservation-only sync with a newly paid order pushes nothing; a sync-orders run with the order still unpaid does, once', async () => {
  const { userId, order } = await seed('paidscope');
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  assert.equal(pushes.length, 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 1);
  assert.equal(pushes.length, 1);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 0);
  assert.equal(pushes.length, 1);
});

test('an order paid at BFMR that is not in this run\'s items is never pushed by that run; once it is in the items and still unpaid, one push', async () => {
  const { userId, order } = await seed('notinitems');
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set<number>()), 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id + 1000])), 0);
  assert.equal(await alertGroupChecks(userId, 'bfmr'), 0);
  assert.equal(pushes.length, 0);
  // the page still lists it
  assert.ok((await openFindings(userId)).findings.some(f => f.code === 'paid_mismatch'));
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 1);
  assert.equal(pushes.length, 1);
});

test('two alerts at once tell a finding once', async () => {
  const { userId, order } = await seed('concurrent');
  pushes = [];
  const ids = new Set([order.id]);
  const r = await Promise.all([alertGroupChecks(userId, 'bfmr', ids), alertGroupChecks(userId, 'bfmr', ids)]);
  assert.equal(pushes.length, 1);
  assert.equal(r[0] + r[1], 1);
});

test('the digest bank-audit count leaves the group checks out; the page still lists them', async () => {
  const { userId } = await seed('digest');
  const open = await openFindings(userId);
  assert.ok(open.findings.some(f => (f.kind as string) === 'group_check' && f.severity === 'problem'));
  assert.equal((await auditCountsFor(userId)).problems, 0);
});

// ---- findings that go away are forgotten, so a recurrence is new ----
const bgStamp = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}-${d.getUTCFullYear()}, 12:00:00`;

test('one push per commitment: a not-sent finding that goes away because the order was submitted keeps its entries, so the next order not sent does not push again; the entries go when the commitment closes', async () => {
  const userId = (await prisma.user.create({ data: { name: 'recur' } })).id;
  await upsertSetting(userId, 'pushover_user_key', 'u-test');
  await upsertSetting(userId, 'pushover_app_token', 't-test');
  const mk = (n: string) => prisma.order.create({ data: { userId, platform: 'Acme', orderNumber: `recur-${n}`, orderDate: new Date(), cost: 10, subtotalAmount: 10, taxAmount: 0, trackingNumbers: `TRK-${n}` } });
  const [a, b] = [await mk('a'), await mk('b')];
  const cmt = await prisma.buyingGroupCommitment.create({ data: {
    userId, commitmentId: 'CM-RECUR', dealId: 'DL-1', dealTitle: 'Widget', count: 4, fulfilled: 0, price: 1, total: 4, status: 'ACTIVE',
    expiryDay: new Date(Date.now() + 9 * 86_400_000),
    raw: JSON.stringify({ tracking_linked_required: true, tracking_link_state: 'PENDING', tracking_link_expiry_date: bgStamp(new Date(Date.now() + 5 * 86_400_000)) }),
    orderLinks: { create: [{ orderId: a.id, quantity: 1 }] },
  } });
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'none'), 1);
  const f = (await openFindings(userId)).findings.find(x => x.code === 'tracking_link')!;
  assert.ok(await dismissFinding(userId, f.key));
  // A is submitted: the finding goes away; the run forgets it.
  await prisma.order.update({ where: { id: a.id }, data: { trackingSubmittedToBg: true } });
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  // The commitment is still open and asks for tracking: the finding going quiet is progress, not a resolution. Entries stay.
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 1, 'dismissal kept while the commitment is open');
  // B is linked and not sent: the same problem on the same commitment, already told and reviewed.
  await prisma.orderCommitmentLink.create({ data: { orderId: b.id, commitmentId: cmt.id, quantity: 1 } });
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  assert.equal(pushes.length, 1, 'exactly one push for the commitment');
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  assert.equal(pushes.length, 1);
  // Worse still pushes: a second order not sent while the first is not submitted either.
  await prisma.order.update({ where: { id: a.id }, data: { trackingSubmittedToBg: false } });
  assert.equal(await alertGroupChecks(userId, 'none'), 1);
  assert.equal(pushes.length, 2);
  // The commitment closes: the entries are forgotten.
  await prisma.buyingGroupCommitment.update({ where: { id: cmt.id }, data: { status: 'EXPIRED' } });
  await alertGroupChecks(userId, 'none'); // an expired, unfulfilled commitment may raise its own different finding
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 0, 'forgotten once the commitment is closed');
});

test('a partial bfmr run forgets paid entries only for orders in its item set; a none run never touches them', async () => {
  const { userId, order } = await seed('partialforget');
  pushes = [];
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 1);
  const f = (await openFindings(userId)).findings.find(x => x.code === 'paid_mismatch')!;
  assert.ok(await dismissFinding(userId, f.key));
  const gone = await prisma.groupPayment.findFirst({ where: { userId } });
  await prisma.groupPayment.delete({ where: { id: gone!.id } });
  const told = async () => String((await prisma.setting.findFirst({ where: { userId, key: 'group_checks_told' } }))?.value ?? '');
  // The finding is absent now. A run whose items exclude the order, and a none run, leave its entries alone.
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id + 1000])), 0);
  assert.equal(await alertGroupChecks(userId, 'none'), 0);
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 1, 'dismissal intact');
  assert.ok((await told()).includes(f.key), 'told entry intact');
  // A run that has the order in its items forgets both.
  assert.equal(await alertGroupChecks(userId, 'bfmr', new Set([order.id])), 0);
  assert.equal(await prisma.bankAuditDismissal.count({ where: { userId } }), 0);
  assert.ok(!(await told()).includes(f.key));
});
