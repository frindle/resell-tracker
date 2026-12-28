// DB-level: storing payment rows, matching, confirm (idempotent), normal payouts untouched. Made-up data only.
// Run with `npm run test:bg-claims-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bgclaims-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.EXTENSION_DATA_KEY = 'ab'.repeat(32);
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const run = await import('./bgClaimsRun.ts');
const { confirmClaim, unlinkClaim } = await import('./bgClaimsConfirm.ts');
const { recordGroupPaymentTotal } = await import('./groupPayments.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

async function setup() {
  const user = await prisma.user.create({ data: { name: `claims ${Math.random()}` } });
  const buyer = await prisma.buyer.create({ data: { name: `BuyingGroup ${user.id}` } });
  const mk = (num: string, extra: Record<string, unknown> = {}) => prisma.order.create({
    data: { userId: user.id, platform: 'Acme', orderNumber: num, orderDate: new Date('2027-01-10T12:00:00Z'), cost: 10, bgExpectedPayout: 398,
      overdueAt: new Date('2027-02-01T12:00:00Z'), buyerId: buyer.id, ...extra },
  });
  return { u: user.id, mk };
}
const row = (id: string, over: Record<string, unknown> = {}) => ({ payment_id: id, amount: '398.00', type: 'CLAIM', status: 'PAID', paid_dt: '02-10-2027 10:00:00', created_dt: '02-09-2027 10:00:00', ...over });

test('exact tracking match links the claim fields only; the normal payout is untouched', async () => {
  const { u, mk } = await setup();
  const o = await mk('A1', { trackingNumbers: 'TBA000111222', bgPaidAmount: 12.5 });
  const p = row('P-T1', { memo: 'TBA000111222' });
  await recordGroupPaymentTotal(u, 'bg', 'P-T1', 398, '2027-02-10', null);
  await run.storeBgPaymentRaw(u, [p]);
  assert.equal((await prisma.groupPayment.findFirst({ where: { userId: u, externalRef: 'P-T1' } }))?.payType, 'CLAIM');
  const c = await run.syncBgClaims(u, [p], new Set(), new Map());
  assert.equal(c.matched, 1);
  const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(after.bgClaimPaidAmount, 398);
  assert.equal(after.bgClaimPaidAt, '2027-02-10');
  assert.equal(after.bgPaidAmount, 12.5);
});

test('a suggestion writes nothing to the order until confirmed; confirm is idempotent', async () => {
  const { u, mk } = await setup();
  const o = await mk('B1');
  const p = row('P-S1');
  assert.equal((await run.syncBgClaims(u, [p], new Set(), new Map())).suggested, 1);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).bgClaimPaidAmount, null);
  assert.deepEqual(await confirmClaim(u, 'P-S1', o.id + 999), { ok: false, status: 400, error: 'no such order' });
  assert.deepEqual(await confirmClaim(u, 'P-S1', o.id), { ok: true, already: false });
  assert.deepEqual(await confirmClaim(u, 'P-S1', o.id), { ok: true, already: true });
  const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(after.bgClaimPaidAmount, 398);
  assert.equal(after.bgPaidAmount, null);
  // a later sync leaves the confirmed match alone
  await run.syncBgClaims(u, [p], new Set(), new Map());
  assert.equal((await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-S1' } })).status, 'matched');
});

test('two same-amount orders stay unmatched; the user picks one', async () => {
  const { u, mk } = await setup();
  const a = await mk('C1'), b = await mk('C2');
  assert.equal((await run.syncBgClaims(u, [row('P-X1')], new Set(), new Map())).unmatched, 1);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: a.id } })).bgClaimPaidAmount, null);
  assert.deepEqual(await confirmClaim(u, 'P-X1', b.id), { ok: true, already: false });
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: b.id } })).bgClaimPaidAmount, 398);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: a.id } })).bgClaimPaidAmount, null);
});

test('a normal payment creates no claim row', async () => {
  const { u, mk } = await setup();
  await mk('D1');
  await run.syncBgClaims(u, [row('P-N1', { type: 'ACH' })], new Set(), new Map());
  assert.equal(await prisma.groupClaim.count({ where: { userId: u } }), 0);
});

test('claims list: rows found by payment_id match by tracking, store the claim id and row json; a SUCCESS-less reply stays suggested', async () => {
  const { u, mk } = await setup();
  const o1 = await mk('C1', { trackingNumbers: 'TBA000111222' });
  const o2 = await mk('C2', { trackingNumbers: '1Z999AA10123456784' });
  const rows = [row('P-C1', { note: 'Claim CL-0000000001' }), row('P-C2', { note: 'Claim CL-0000000002' })];
  for (const r of rows) await recordGroupPaymentTotal(u, 'bg', String(r.payment_id), 398, '2027-02-10', null);
  await run.storeBgPaymentRaw(u, rows);
  const t: Record<string, [string, string]> = { 'CL-0000000001': ['P-C1', 'TBA000111222'], 'CL-0000000002': ['P-C2', '1Z999AA10123456784'] };
  const filters: (string | null)[] = [];
  const c = await run.syncBgClaims(u, rows, new Set(), new Map(), async id => {
    filters.push(id);
    return { status: 'SUCCESS', payload: { data_count: 1, data: [{ claim_id: id, payment_id: t[id!][0], order: { order_id: 'O-1', tracking_id: t[id!][1] } }] } };
  });
  assert.equal(c.matched, 2);
  assert.deepEqual(filters.sort(), ['CL-0000000001', 'CL-0000000002']);
  const a = await prisma.order.findUniqueOrThrow({ where: { id: o1.id } });
  const b = await prisma.order.findUniqueOrThrow({ where: { id: o2.id } });
  assert.deepEqual([a.bgClaimId, b.bgClaimId], ['CL-0000000001', 'CL-0000000002']);
  const stored = await prisma.groupPayment.findFirstOrThrow({ where: { userId: u, externalRef: 'P-C1' } });
  assert.equal(JSON.parse(stored.claimJson!).payment_id, 'P-C1');
  const f = await setup();
  await f.mk('D1');
  const fr = row('P-D1', { note: 'Claim CL-0000000003' });
  const fc = await run.syncBgClaims(f.u, [fr], new Set(), new Map(), async () => ({ payload: { data: [] } }));
  assert.equal(fc.suggested, 1);
  const fd = await run.syncBgClaims(f.u, [fr], new Set(), new Map(), async () => { throw new Error('down'); });
  assert.equal(fd.suggested, 1);
});

test('a user confirm made between the snapshot and the write is not overwritten', async () => {
  const { u, mk } = await setup();
  await mk('E1');
  const b = await mk('E2');
  const p = row('P-E1');
  await run.syncBgClaims(u, [p], new Set(), new Map(), async () => {
    // the claims list call is the window between the snapshot and the write
    await prisma.groupClaim.create({ data: { userId: u, paymentId: 'P-E1', amountCents: 39800, paidDate: '2027-02-10', status: 'unmatched', candidates: JSON.stringify([b.id]) } });
    assert.deepEqual(await confirmClaim(u, 'P-E1', b.id), { ok: true, already: false });
    return {};
  });
  const c = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-E1' } });
  assert.deepEqual([c.status, c.orderId], ['matched', b.id]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: b.id } })).bgClaimPaidAmount, 398);
});

test('a link that fails leaves the row not matched', async () => {
  const { u, mk } = await setup();
  const o = await mk('F1', { trackingNumbers: 'TBA000333444' });
  const p = row('P-F1', { memo: 'TBA000333444' });
  const c = await run.syncBgClaims(u, [p], new Set(), new Map(), async () => { await prisma.order.delete({ where: { id: o.id } }); return {}; });
  assert.equal(c.matched, 0);
  const claim = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-F1' } });
  assert.notEqual(claim.status, 'matched');
});

test('two claims naming two packages of one order both link; the amount is the sum and a re-run keeps it', async () => {
  const { u, mk } = await setup();
  const o = await mk('G1', { trackingNumbers: '1Z999AA10000000001, 1Z999AA10000000002' });
  const ps = [row('P-G1', { amount: '100.10', memo: '1Z999AA10000000001' }), row('P-G2', { amount: '50.20', memo: '1Z999AA10000000002' })];
  assert.equal((await run.syncBgClaims(u, ps, new Set(), new Map())).matched, 2);
  const get = () => prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal((await get()).bgClaimPaidAmount, 150.3);
  await run.syncBgClaims(u, ps, new Set(), new Map());
  assert.equal((await get()).bgClaimPaidAmount, 150.3);
  assert.equal(await prisma.groupClaim.count({ where: { userId: u, orderId: o.id, status: 'matched' } }), 2);
});

test('a claim id embedded in text matches the order that carries it', async () => {
  const { u, mk } = await setup();
  const o = await mk('H1', { bgClaimId: 'CL-0000000001', bgExpectedPayout: 1 });
  assert.equal((await run.syncBgClaims(u, [row('P-H1', { memo: 'Claim#CL-0000000001' })], new Set(), new Map())).matched, 1);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).bgClaimPaidAmount, 398);
});

async function linked(u: number, o: { id: number }, id: string, amount: number, date: string, memo: string, claimId?: string) {
  const p = row(id, { amount: amount.toFixed(2), paid_dt: `${date.slice(5, 7)}-${date.slice(8)}-${date.slice(0, 4)} 10:00:00`, memo, ...(claimId ? { claim_id: claimId } : {}) });
  await run.syncBgClaims(u, [p], new Set(), new Map());
  assert.equal((await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: id } })).orderId, o.id);
}

test('unlink recomputes the order total; two claims, unlink one leaves the other; unlinked again is 409', async () => {
  const { u, mk } = await setup();
  const o = await mk('U1', { trackingNumbers: '1Z999AA10000000001, 1Z999AA10000000002' });
  await linked(u, o, 'P-U1', 100.1, '2027-02-10', '1Z999AA10000000001', 'CL-0000000011');
  await linked(u, o, 'P-U2', 50.2, '2027-02-20', '1Z999AA10000000002', 'CL-0000000012');
  let cur = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(cur.bgClaimPaidAmount, 150.3);
  assert.equal(cur.bgClaimPaidAt, '2027-02-20');
  assert.deepEqual(await unlinkClaim(u, 'P-U2'), { ok: true });
  cur = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.equal(cur.bgClaimPaidAmount, 100.1);
  assert.equal(cur.bgClaimPaidAt, '2027-02-10');
  assert.equal(cur.bgClaimId, 'CL-0000000011');
  const gone = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-U2' } });
  assert.deepEqual([gone.status, gone.orderId], ['unmatched', null]);
  assert.deepEqual(await unlinkClaim(u, 'P-U2'), { ok: false, status: 409, error: 'claim payment is not linked' });
  assert.deepEqual(await unlinkClaim(u, 'P-NOPE'), { ok: false, status: 404, error: 'no such claim payment' });
  assert.deepEqual(await unlinkClaim(u + 999, 'P-U1'), { ok: false, status: 404, error: 'no such claim payment' });
  // the last claim: fields go back to null and the claim id the sync wrote is cleared
  assert.deepEqual(await unlinkClaim(u, 'P-U1'), { ok: true });
  cur = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
  assert.deepEqual([cur.bgClaimPaidAmount, cur.bgClaimPaidAt, cur.bgClaimId], [null, null, null]);
  // a later sync neither links nor re-suggests the unlinked pair
  const p = row('P-U1', { amount: '100.10', memo: '1Z999AA10000000001', claim_id: 'CL-0000000011' });
  await run.syncBgClaims(u, [p], new Set(), new Map());
  const again = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-U1' } });
  assert.deepEqual([again.status, again.orderId], ['unmatched', null]);
  assert.equal((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).bgClaimPaidAmount, null);
});

const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });

test('two claims on one order: unlink one, re-confirm it, the total is the sum again', async () => {
  const { u, mk } = await setup();
  const o = await mk('R1', { trackingNumbers: '1Z999AA10000000001, 1Z999AA10000000002' });
  await linked(u, o, 'P-R1', 100.1, '2027-02-10', '1Z999AA10000000001');
  await linked(u, o, 'P-R2', 50.2, '2027-02-20', '1Z999AA10000000002');
  assert.deepEqual(await unlinkClaim(u, 'P-R2'), { ok: true });
  assert.equal((await get(o.id)).bgClaimPaidAmount, 100.1);
  assert.deepEqual(await confirmClaim(u, 'P-R2', o.id), { ok: true, already: false });
  assert.equal((await get(o.id)).bgClaimPaidAmount, 150.3);
  assert.equal((await get(o.id)).bgClaimPaidAt, '2027-02-20');
  // a payment linked to one order cannot be confirmed onto another
  const other = await mk('R2');
  assert.equal((await confirmClaim(u, 'P-R2', other.id)).ok, false);
  assert.equal((await get(other.id)).bgClaimPaidAmount, null);
});

test('an unlinked (payment, order) pair is not re-suggested; confirm moves the payment to the right order of the same user', async () => {
  const { u, mk } = await setup();
  const wrong = await mk('M1', { trackingNumbers: '1Z999AA10000000001' });
  const right = await mk('M2', { bgExpectedPayout: 5 });
  await linked(u, wrong, 'P-M1', 398, '2027-02-10', '1Z999AA10000000001');
  assert.deepEqual(await unlinkClaim(u, 'P-M1'), { ok: true });
  const p = row('P-M1', { memo: '1Z999AA10000000001' });
  await run.syncBgClaims(u, [p], new Set(), new Map());
  const c = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-M1' } });
  assert.deepEqual([c.status, c.orderId, c.candidates], ['unmatched', null, null]);
  assert.deepEqual(await confirmClaim(u, 'P-M1', right.id), { ok: true, already: false });
  assert.equal((await get(right.id)).bgClaimPaidAmount, 398);
  assert.equal((await get(wrong.id)).bgClaimPaidAmount, null);
  // another user's order is refused
  const f = await setup();
  const foreign = await f.mk('M3');
  await run.syncBgClaims(u, [row('P-M9')], new Set(), new Map());
  assert.equal((await confirmClaim(u, 'P-M9', foreign.id)).ok, false);
  // an order of this user whose buyer is not BuyingGroup is refused too
  const other = await prisma.buyer.create({ data: { name: `Other Buyer ${u}` } });
  const nonBg = await mk('M4', { buyerId: other.id });
  assert.deepEqual(await confirmClaim(u, 'P-M9', nonBg.id), { ok: false, status: 400, error: 'no such order' });
});

test('a confirm and unlink between the snapshot and the write is not overwritten by the sync', async () => {
  const { u, mk } = await setup();
  const o = await mk('W1', { trackingNumbers: '1Z999AA10000000009' });
  const p = row('P-W1', { memo: '1Z999AA10000000009' });
  await run.syncBgClaims(u, [row('P-W1', { memo: 'nothing' })], new Set(), new Map()); // row exists, snapshot will see it
  await prisma.groupClaim.update({ where: { userId_paymentId: { userId: u, paymentId: 'P-W1' } }, data: { status: 'suggested', orderId: o.id } });
  await run.syncBgClaims(u, [p], new Set(), new Map(), async () => {
    assert.deepEqual(await confirmClaim(u, 'P-W1', o.id), { ok: true, already: false });
    assert.deepEqual(await unlinkClaim(u, 'P-W1'), { ok: true });
    return {};
  });
  const c = await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-W1' } });
  assert.deepEqual([c.status, c.orderId, c.via], ['unmatched', null, 'unlinked']);
  assert.equal((await get(o.id)).bgClaimPaidAmount, null);
});

test('an amount written with a thousands comma is read in full', async () => {
  const { u, mk } = await setup();
  const o = await mk('T9', { trackingNumbers: '1Z999AA10000000008' });
  await run.syncBgClaims(u, [row('P-T9', { amount: '1,234.56', memo: '1Z999AA10000000008' })], new Set(), new Map());
  assert.equal((await get(o.id)).bgClaimPaidAmount, 1234.56);
});

test('a memo "not a claim" with a tracking number is not linked', async () => {
  const { u, mk } = await setup();
  const o = await mk('N9', { trackingNumbers: '1Z999AA10000000007' });
  await run.syncBgClaims(u, [row('P-N9', { type: 'ACH', memo: 'not a claim 1Z999AA10000000007', reason: 'no claim' })], new Set(), new Map());
  assert.equal(await prisma.groupClaim.count({ where: { userId: u } }), 0);
  assert.equal((await get(o.id)).bgClaimPaidAmount, null);
});

test('unlink clears a claim id only when the matcher wrote it, not one the user typed', async () => {
  const { u, mk } = await setup();
  const typed = await mk('K1', { trackingNumbers: '1Z999AA10000000006', bgClaimId: 'CL-0000000077' });
  await linked(u, typed, 'P-K1', 398, '2027-02-10', '1Z999AA10000000006', 'CL-0000000077');
  assert.deepEqual(await unlinkClaim(u, 'P-K1'), { ok: true });
  assert.equal((await get(typed.id)).bgClaimId, 'CL-0000000077');
  const auto = await mk('K2', { trackingNumbers: '1Z999AA10000000005' });
  await linked(u, auto, 'P-K2', 398, '2027-02-10', '1Z999AA10000000005', 'CL-0000000078');
  assert.equal((await get(auto.id)).bgClaimId, 'CL-0000000078');
  assert.deepEqual(await unlinkClaim(u, 'P-K2'), { ok: true });
  assert.equal((await get(auto.id)).bgClaimId, null);
});

test('one payment split across two orders: even split, idempotent, 409 for another set, bad amounts 400, unlink undoes both', async () => {
  const { u, mk } = await setup();
  const a = await mk('M1'), b = await mk('M2'), c = await mk('M3');
  await run.syncBgClaims(u, [row('P-M1', { amount: '758.13' })], new Set(), new Map());
  const get = (id: number) => prisma.order.findUniqueOrThrow({ where: { id } });
  assert.deepEqual(await confirmClaim(u, 'P-M1', [a.id, b.id], [1, 2]), { ok: false, status: 400, error: 'amountsCents must match orderIds and sum to the payment amount' });
  assert.deepEqual(await confirmClaim(u, 'P-M1', [a.id, b.id]), { ok: true, already: false });
  assert.deepEqual([(await get(a.id)).bgClaimPaidAmount, (await get(b.id)).bgClaimPaidAmount], [379.07, 379.06]); // the odd cent goes to the first order
  assert.equal((await get(b.id)).bgClaimPaidAt, '2027-02-10');
  assert.deepEqual(await confirmClaim(u, 'P-M1', [b.id, a.id]), { ok: true, already: true });
  assert.deepEqual(await confirmClaim(u, 'P-M1', [a.id, c.id]), { ok: false, status: 409, error: 'claim payment is linked to another order' });
  assert.deepEqual(await unlinkClaim(u, 'P-M1'), { ok: true });
  assert.deepEqual([(await get(a.id)).bgClaimPaidAmount, (await get(b.id)).bgClaimPaidAmount], [null, null]);
  assert.deepEqual(await confirmClaim(u, 'P-M1', [a.id, c.id], [50000, 25813]), { ok: true, already: false });
  assert.deepEqual([(await get(a.id)).bgClaimPaidAmount, (await get(c.id)).bgClaimPaidAmount], [500, 258.13]);
});

test('a stored unlinked row for a PURCHASE payout goes away; a matched row stays; a real CLAIM still auto-links by tracking', async () => {
  const { u, mk } = await setup();
  const o = await mk('E1', { trackingNumbers: 'TBA000333444' });
  const stale = row('P-E1', { type: 'ACH' });
  const kept = row('P-E2', { type: 'ACH', amount: '12.00' });
  const unassigned = new Set(['P-E1', 'P-E2']);
  await run.syncBgClaims(u, [stale, kept], unassigned, new Map());
  assert.equal(await prisma.groupClaim.count({ where: { userId: u, paymentId: 'P-E1' } }), 1);
  assert.deepEqual(await confirmClaim(u, 'P-E2', o.id), { ok: true, already: false });
  await run.syncBgClaims(u, [{ ...stale, reason: 'PURCHASE' }, { ...kept, reason: 'PURCHASE' }], unassigned, new Map());
  assert.equal(await prisma.groupClaim.count({ where: { userId: u, paymentId: 'P-E1' } }), 0);
  assert.equal((await prisma.groupClaim.findFirstOrThrow({ where: { userId: u, paymentId: 'P-E2' } })).status, 'matched');
  const real = row('P-E3', { memo: 'TBA000333444', reason: 'CLAIM' });
  assert.equal((await run.syncBgClaims(u, [real], new Set(['P-E3']), new Map())).matched, 1);
});
