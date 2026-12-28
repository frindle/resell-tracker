// Stores BuyingGroup's payment rows (type + raw fields) and links claim payments to orders. See lib/bgClaims.ts for the rules.
// Money code, kept explicit: an exact match sets only the claim fields (bgClaimPaidAmount / bgClaimPaidAt), never bgPaidAmount;
// a suggestion writes nothing to the order; a matched claim is never changed by a later sync.
// Only linkClaim sets 'matched', in the same transaction as the order write; the sync stores a matcher 'matched' as 'unmatched'
// (orderId kept as the suggestion) until the link succeeds.
import type { Prisma } from '../app/generated/prisma/client';
import { prisma } from '@/lib/db';
import { dayOf } from './groupPaymentDay.ts';
import { toCents } from './bgPaymentLedger.ts';
import { matchAll, claimIdOf, isIdShaped, isClaimCandidate, norm, fetchClaimRows, pickClaimRow, parseClaim, UNFILTERED, type ClaimOrder, type ClaimPayment } from './bgClaims.ts';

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
    const amountCents = toCents(p.amount ?? '0') ?? 0;
    if (!paymentId || !day || !(amountCents > 0)) continue;
    cands.push({ paymentId, type: p.type == null ? null : String(p.type), amountCents, paidDate: day, raw: p, unassigned: unassignedIds.has(paymentId) });
  }
  const rows = await prisma.order.findMany({
    where: { userId, buyer: { name: { contains: 'BuyingGroup' } } },
    select: { id: true, bgClaimId: true, trackingNumbers: true, groupReferenceId: true, bgExpectedPayout: true, salePrice: true, bgPaidAmount: true, bgClaimPaidAmount: true, lost: true, overdueAt: true, orderDate: true },
  });
  const existing = new Map((await prisma.groupClaim.findMany({ where: { userId } })).map(c => [c.paymentId, c]));
  // Orders a confirmed claim already holds are not offered again as amount-only suggestions (exact matches may still add to them).
  const held = new Set([...existing.values()].filter(c => c.status === 'matched' && c.orderId != null).map(c => c.orderId!));
  const orders: ClaimOrder[] = rows.map(o => {
    const exp = o.bgExpectedPayout ?? o.salePrice;
    return {
      id: o.id, bgClaimId: o.bgClaimId, trackingNumbers: o.trackingNumbers, groupRef: o.groupReferenceId,
      expectedCents: exp == null ? null : Math.round(exp * 100), paidCents: o.bgPaidAmount == null ? null : Math.round(o.bgPaidAmount * 100),
      claimPaid: o.bgClaimPaidAmount != null || held.has(o.id), lost: o.lost, overdueAt: toDay(o.overdueAt), orderDate: toDay(o.orderDate) ?? '',
    };
  });
  // Read the claims list for each unlinked claim payment (one call per claim id, or one unfiltered page when it names none; cached,
  // capped), pick the row whose payment_id is the payment's, and let its tracking number / order id pick the order.
  const known = new Set(orders.map(o => norm(o.bgClaimId ?? '')).filter(Boolean));
  const idOf = (c: ClaimPayment) => claimIdOf(c);
  // A payment naming a claim id an order already carries matches on that id and needs no list call.
  const todo = cands.filter(c => existing.get(c.paymentId)?.status !== 'matched' && isClaimCandidate(c) && !known.has(norm(idOf(c) ?? '')));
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
  const results = matchAll(cands.filter(c => existing.get(c.paymentId)?.status !== 'matched'), orders, receiptOrderIds);
  const count = { matched: 0, suggested: 0, unmatched: 0 };
  for (const p of cands) {
    const old = existing.get(p.paymentId);
    // A stored row that is not matched, not unlinked by the user, and no longer a claim candidate (a normal payout) goes away.
    if (old && old.status !== 'matched' && old.via !== UNLINKED && !old.unlinkedOrders && !isClaimCandidate(p)) {
      await prisma.groupClaim.deleteMany({ where: { id: old.id, status: { not: 'matched' } } });
      continue;
    }
    const r = results.get(p.paymentId);
    if (!r || existing.get(p.paymentId)?.status === 'matched') continue;
    // A payment that is not a claim candidate and has no row stays out of the table.
    if (r.status === 'unmatched' && r.claimId == null && r.candidates.length === 0 && !existing.has(p.paymentId)) {
      if (!isClaimCandidate(p)) continue;
    }
    // A row the user unlinked is never auto-linked again: a matcher 'matched' comes back as a suggestion the user may confirm.
    const snap = existing.get(p.paymentId);
    const wasUnlinked = snap?.via === UNLINKED;
    const gone = new Set(parseIds(snap?.unlinkedOrders));
    let rr = wasUnlinked && r.status === 'matched' ? { ...r, status: 'suggested' as const } : r;
    // An (payment, order) pair the user unlinked is never offered again; the user may still confirm any order.
    if (rr.orderId != null && gone.has(rr.orderId)) rr = { ...rr, status: 'unmatched' as const, orderId: null, via: null };
    rr = { ...rr, candidates: rr.candidates.filter(id => !gone.has(id)) };
    const data = {
      claimId: rr.claimId ?? p.claim?.claimId ?? claimIdOf(p), payType: p.type, amountCents: p.amountCents, paidDate: p.paidDate,
      orderId: rr.orderId, status: rr.status === 'matched' ? 'unmatched' : rr.status, via: wasUnlinked ? UNLINKED : rr.via, candidates: rr.candidates.length ? JSON.stringify(rr.candidates) : null,
    };
    try {
      // One transaction per payment: re-read the row (a confirm or a concurrent sync may have matched it since the snapshot), store
      // the result, and link. A failed link rolls the link back and leaves the stored row not matched.
      const outcome = await prisma.$transaction(async tx => {
        const cur = await tx.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId: p.paymentId } } });
        if (cur?.status === 'matched') return null;
        // The row changed since the snapshot (a confirm, an unlink, another sync): leave it to its newer state.
        if ((cur?.status ?? null) !== (snap?.status ?? null) || (cur?.via ?? null) !== (snap?.via ?? null) || (cur?.unlinkedOrders ?? null) !== (snap?.unlinkedOrders ?? null)) return null;
        await tx.groupClaim.upsert({ where: { userId_paymentId: { userId, paymentId: p.paymentId } }, update: data, create: { userId, paymentId: p.paymentId, ...data } });
        if (rr.status !== 'matched' || rr.orderId == null) return data.status as 'suggested' | 'unmatched';
        if (!(await linkClaimTx(tx, userId, p.paymentId, rr.orderId, rr.via))) return 'unmatched' as const;
        if (data.claimId && isIdShaped(data.claimId)) {
          const set = await tx.order.updateMany({ where: { id: rr.orderId, userId, bgClaimId: null }, data: { bgClaimId: data.claimId } });
          if (set.count) await tx.groupClaim.updateMany({ where: { userId, paymentId: p.paymentId }, data: { setsOrderClaimId: true } });
        }
        return 'matched' as const;
      });
      if (outcome) count[outcome]++;
    } catch (e) {
      console.warn('[bg/claims] user %s: payment %s not stored: %s', userId, p.paymentId, String(e).slice(0, 160));
    }
  }
  return count;
}

export const parseIds = (j: string | null | undefined): number[] => { try { const a = JSON.parse(j ?? '[]'); return Array.isArray(a) ? a.filter((x): x is number => Number.isInteger(x)) : []; } catch { return []; } };

/** `via` of a row the user unlinked: the sync keeps it a suggestion. */
export const UNLINKED = 'unlinked';
const EXACT_VIA = new Set(['claim-id', 'tracking', 'order-ref', 'receipt', 'manual']);

/** Link one claim payment to one order: the claim fields only. Returns false when it cannot link. */
export async function linkClaim(userId: number, paymentId: string, orderId: number, via: string | null): Promise<boolean> {
  return prisma.$transaction(tx => linkClaimTx(tx, userId, paymentId, orderId, via));
}

/**
 * The same, inside the caller's transaction. An exact match (claim id, tracking, order ref, receipt) or a user's confirm ('manual') may add to an order that already
 * holds claim payments (one order, several lost packages); an amount-only link refuses an order that already holds one.
 * The order's bgClaimPaidAmount is recomputed from its matched claim rows (in cents), never incremented, so a re-run changes nothing.
 */
export async function linkClaimTx(tx: Prisma.TransactionClient, userId: number, paymentId: string, orderId: number, via: string | null): Promise<boolean> {
  const claim = await tx.groupClaim.findUnique({ where: { userId_paymentId: { userId, paymentId } } });
  const order = await tx.order.findFirst({ where: { id: orderId, userId }, select: { id: true } });
  if (!claim || !order) return false;
  if (claim.status === 'matched' && claim.orderId !== orderId) return false;
  if (!(via != null && EXACT_VIA.has(via))) {
    const other = await tx.groupClaim.findFirst({ where: { userId, orderId, status: 'matched', NOT: { paymentId } } });
    if (other) return false;
  }
  await tx.groupClaim.update({ where: { id: claim.id }, data: { status: 'matched', orderId, via: via ?? claim.via, candidates: null } });
  await recomputeOrderClaimTx(tx, userId, orderId);
  return true;
}

/** Recompute an order's claim fields from its matched claim rows (cents), a split payment counting only this order's share. No matched row left: both fields are null. */
export async function recomputeOrderClaimTx(tx: Prisma.TransactionClient, userId: number, orderId: number): Promise<void> {
  const matched = await tx.groupClaim.findMany({
    where: { userId, status: 'matched', OR: [{ orderId }, { shares: { some: { orderId } } }] },
    select: { amountCents: true, paidDate: true, shares: { where: { orderId }, select: { amountCents: true } } },
  });
  const cents = matched.reduce((n, c) => n + (c.shares[0]?.amountCents ?? c.amountCents), 0);
  const lastPaid = matched.reduce((d, c) => (c.paidDate > d ? c.paidDate : d), '');
  await tx.order.updateMany({ where: { id: orderId, userId }, data: matched.length ? { bgClaimPaidAmount: cents / 100, bgClaimPaidAt: lastPaid } : { bgClaimPaidAmount: null, bgClaimPaidAt: null } });
}
