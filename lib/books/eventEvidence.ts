// Database side of stamps.ts: a user's stamps, every go-live they have had, and dates the bank and the groups' own payment
// records hold for an order. Reads only.
import { prisma } from '../db';
import { getGoLive } from './service.ts';
import { DAY_RE } from './dates.ts';
import { type Evidence, type StampRow, goLivesOf } from './stamps.ts';

const chunks = <T>(a: readonly T[], n = 500): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));

/** Stamps of this user's orders only (the table has no userId: pass ids that came from the user's own orders). */
export async function loadStamps(orderIds: readonly number[]): Promise<Map<number, StampRow[]>> {
  const out = new Map<number, StampRow[]>();
  for (const ids of chunks(orderIds)) {
    for (const r of await prisma.orderEventDate.findMany({ where: { orderId: { in: ids } }, orderBy: { event: 'asc' } })) {
      (out.get(r.orderId) ?? out.set(r.orderId, []).get(r.orderId)!).push({ event: r.event, date: r.date, inferred: r.inferred });
    }
  }
  return out;
}

export async function loadGoLives(userId: number): Promise<Set<string>> {
  const [current, openings, audit] = await Promise.all([
    getGoLive(userId),
    prisma.journalEntry.findMany({ where: { userId, source: 'opening' }, select: { date: true } }),
    prisma.auditLog.findMany({ where: { userId, action: 'golive' }, select: { before: true, after: true } }),
  ]);
  const audited: string[] = [];
  for (const a of audit) for (const j of [a.before, a.after]) {
    try { const v = JSON.parse(j ?? '{}')?.goLive; if (typeof v === 'string' && DAY_RE.test(v)) audited.push(v); } catch { /* unreadable: nothing to learn */ }
  }
  return goLivesOf({ current, openingDates: openings.map(o => o.date), audited });
}

/** The first day a payment for the order is on record (group payment, payout day, linked bank deposit), and each return's refund day at the bank. */
export async function loadEvidence(userId: number): Promise<Map<number, Evidence>> {
  const out = new Map<number, Evidence>();
  const at = (id: number) => out.get(id) ?? out.set(id, {}).get(id)!;
  const paid = (id: number, day: string | null | undefined) => {
    const d = day?.slice(0, 10);
    if (!d || !DAY_RE.test(d)) return;
    const e = at(id);
    if (!e.paid || d < e.paid) e.paid = d;
  };
  const [orders, payments, links] = await Promise.all([
    prisma.order.findMany({ where: { userId, bgPayoutDay: { not: null } }, select: { id: true, bgPayoutDay: true } }),
    prisma.groupPaymentOrder.findMany({ where: { payment: { userId } }, select: { orderId: true, payment: { select: { paidDate: true } } } }),
    prisma.bankMatch.findMany({ where: { userId, kind: { in: ['payout', 'order_refund'] } }, select: { kind: true, refId: true, txn: { select: { postedDate: true, amountCents: true } } } }),
  ]);
  for (const o of orders) paid(o.id, o.bgPayoutDay);
  for (const p of payments) paid(p.orderId, p.payment.paidDate);
  const refunds = links.filter(l => l.kind === 'order_refund');
  const orderOf = new Map<number, number>();
  for (const ids of chunks([...new Set(refunds.map(l => l.refId))])) {
    for (const r of await prisma.orderReturn.findMany({ where: { id: { in: ids }, order: { userId } }, select: { id: true, orderId: true } })) orderOf.set(r.id, r.orderId);
  }
  for (const l of links) {
    if (l.kind === 'payout') { if (l.txn.amountCents > 0) paid(l.refId, l.txn.postedDate); continue; }
    const orderId = orderOf.get(l.refId);
    if (orderId == null) continue;
    const e = at(orderId);
    e.refunded ??= new Map();
    const prev = e.refunded.get(l.refId);
    if (!prev || l.txn.postedDate < prev) e.refunded.set(l.refId, l.txn.postedDate);
  }
  return out;
}
