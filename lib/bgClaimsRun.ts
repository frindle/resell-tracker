// Stores BuyingGroup's payment rows (type + raw fields) and links claim payments to orders. See lib/bgClaims.ts for the rules.
// Money code, kept explicit: an exact match sets only the claim fields (bgClaimPaidAmount / bgClaimPaidAt), never bgPaidAmount;
// a suggestion writes nothing to the order; a matched claim is never changed by a later sync.
import { prisma } from '@/lib/db';
import { dayOf } from './groupPaymentDay.ts';
import { matchAll, claimIdOf, isClaimCandidate, fetchClaimRows, pickClaimRow, parseClaim, UNFILTERED, type ClaimOrder, type ClaimPayment } from './bgClaims.ts';

export type BgPaymentRow = Record<string, unknown>;

const toDay = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Keep each listed payment's type and raw JSON on its stored GroupPayment row (PAID rows are stored by bgSync first). */
export async function storeBgPaymentRaw(userId: number, payments: BgPaymentRow[]): Promise<void> {
  for (const p of payments) {
    const ref = String(p.payment_id ?? p.key ?? '');
    if (!ref) continue;
    await prisma.groupPayment.updateMany({
      where: { userId, group: 'bg', externalRef: ref },
      data: { payType: p.type == null ? null : String(p.type), rawJson: JSON.stringify(p) },
    });
  }
}

/** Match this sync's PAID payments. unassignedIds: payments the activity ledger could not tie to receipts. */
export async function syncBgClaims(
  userId: number, payments: BgPaymentRow[], unassignedIds: Set<string>, receiptOrderIds: Map<string, number>,
  fetchList?: (claimId: string | null) => Promise<unknown>,
): Promise<{ matched: number; suggested: number; unmatched: number }> {
  const cands: ClaimPayment[] = [];
  for (const p of payments) {
    if (String(p.status ?? '').toUpperCase() !== 'PAID') continue;
    const paymentId = String(p.payment_id ?? p.key ?? '');
    const day = dayOf(String(p.paid_dt ?? '')) ?? dayOf(String(p.processed_dt ?? ''));
    const amountCents = Math.round(parseFloat(String(p.amount ?? '0')) * 100);
    if (!paymentId || !day || !(amountCents > 0)) continue;
    cands.push({ paymentId, type: p.type == null ? null : String(p.type), amountCents, paidDate: day, raw: p, unassigned: unassignedIds.has(paymentId) });
  }
  const rows = await prisma.order.findMany({
    where: { userId, buyer: { name: { contains: 'BuyingGroup' } } },
    select: { id: true, bgClaimId: true, trackingNumbers: true, groupReferenceId: true, bgExpectedPayout: true, salePrice: true, bgPaidAmount: true, bgClaimPaidAmount: true, lost: true, overdueAt: true, orderDate: true },
  });
  const orders: ClaimOrder[] = rows.map(o => {
    const exp = o.bgExpectedPayout ?? o.salePrice;
    return {
      id: o.id, bgClaimId: o.bgClaimId, trackingNumbers: o.trackingNumbers, groupRef: o.groupReferenceId,
      expectedCents: exp == null ? null : Math.round(exp * 100), paidCents: o.bgPaidAmount == null ? null : Math.round(o.bgPaidAmount * 100),
      claimPaid: o.bgClaimPaidAmount != null, lost: o.lost, overdueAt: toDay(o.overdueAt), orderDate: toDay(o.orderDate) ?? '',
    };
  });
  const existing = new Map((await prisma.groupClaim.findMany({ where: { userId } })).map(c => [c.paymentId, c]));
  // Orders a confirmed claim already holds are not offered again.
  const held = new Set([...existing.values()].filter(c => c.status === 'matched' && c.orderId != null).map(c => c.orderId!));
  // Read the claims list for each unlinked claim payment (one call per claim id, or one unfiltered page when it names none; cached,
  // capped), pick the row whose payment_id is the payment's, and let its tracking number / order id pick the order.
  const known = new Set(orders.map(o => (o.bgClaimId ?? '').trim().toUpperCase()).filter(Boolean));
  const idOf = (c: ClaimPayment) => claimIdOf(c);
  // A payment naming a claim id an order already carries matches on that id and needs no list call.
  const todo = cands.filter(c => existing.get(c.paymentId)?.status !== 'matched' && isClaimCandidate(c) && !known.has((idOf(c) ?? '').toUpperCase()));
  let failed = 0;
  const lists = fetchList ? await fetchClaimRows(todo.map(idOf), fetchList, () => { failed++; }) : new Map();
  if (failed) console.warn(`[bg/claims] user ${userId}: ${failed} claims list call(s) failed, skipped`);
  for (const c of todo) {
    const id = idOf(c);
    const row = pickClaimRow(c.paymentId, lists.get(id ?? UNFILTERED) ?? [], id);
    if (!row) continue;
    c.claim = parseClaim(row);
    await prisma.groupPayment.updateMany({ where: { userId, group: 'bg', externalRef: c.paymentId }, data: { claimJson: JSON.stringify(row) } });
  }
  const results = matchAll(cands.filter(c => existing.get(c.paymentId)?.status !== 'matched'), orders.filter(o => !held.has(o.id)), receiptOrderIds);
  const count = { matched: 0, suggested: 0, unmatched: 0 };
  for (const p of cands) {
    const r = results.get(p.paymentId);
    if (!r || existing.get(p.paymentId)?.status === 'matched') continue;
    // A payment that is not a claim candidate and has no row stays out of the table.
    if (r.status === 'unmatched' && r.claimId == null && r.candidates.length === 0 && !existing.has(p.paymentId)) {
      if (!isClaimCandidate(p)) continue;
    }
    const data = {
      claimId: r.claimId ?? p.claim?.claimId ?? claimIdOf(p), payType: p.type, amountCents: p.amountCents, paidDate: p.paidDate,
      orderId: r.orderId, status: r.status, via: r.via, candidates: r.candidates.length ? JSON.stringify(r.candidates) : null,
    };
    await prisma.groupClaim.upsert({ where: { userId_paymentId: { userId, paymentId: p.paymentId } }, update: data, create: { userId, paymentId: p.paymentId, ...data } });
    count[r.status]++;
    if (r.status === 'matched' && r.orderId != null) {
      if (await linkClaim(userId, p.paymentId, r.orderId, r.via) && data.claimId) {
        await prisma.order.updateMany({ where: { id: r.orderId, userId, bgClaimId: null }, data: { bgClaimId: data.claimId } });
      }
    }
  }
  return count;
}

/** Link one claim payment to one order: the claim fields only, once. Returns false when the order already holds another claim payment. */
export async function linkClaim(userId: number, paymentId: string, orderId: number, via: string | null): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const claim = await tx.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } } });
    const order = await tx.order.findFirst({ where: { id: orderId, userId }, select: { bgClaimPaidAmount: true } });
    if (!claim || !order) return false;
    const other = await tx.groupClaim.findFirst({ where: { userId, orderId, status: 'matched', NOT: { paymentId } } });
    if (other) return false;
    await tx.groupClaim.update({ where: { id: claim.id }, data: { status: 'matched', orderId, via: via ?? claim.via, candidates: null } });
    await tx.order.update({ where: { id: orderId }, data: { bgClaimPaidAmount: claim.amountCents / 100, bgClaimPaidAt: claim.paidDate } });
    return true;
  });
}
