// BFMR reservations with a paid date, read into the shape bfmrBatches takes (lib/groupPaymentDay.ts). Reads only.
import { prisma } from './db';
import type { Prisma } from '../app/generated/prisma/client';
import { dayOf, type BfmrPaidRes } from './groupPaymentDay.ts';

export const BFMR_PAID_DAYS = 200;

// SQLite caps the bound values in one statement.
const chunkIds = <T>(xs: T[], n = 500): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

const num = (v: unknown): number | null => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/**
 * One user's reservations paid in the last `days` days (200 by default; null: all of them); with `orderIds`, instead the connected set of those orders (their reservations, the packages those are in, the orders linked there, and so on), however old: day and amount_paid from the raw
 * JSON (date_paid, amount_paid), total_payout kept for a reservation without amount_paid, with the orders each is linked to.
 * Always the whole set for the period, never only some orders' reservations: a package's payment is split over all its items.
 */
export async function loadBfmrPaidRes(userId: number, opts: { now?: Date; days?: number | null; orderIds?: number[] } = {}): Promise<BfmrPaidRes[]> {
  const days = opts.days === undefined ? BFMR_PAID_DAYS : opts.days;
  const datePaid = days == null ? { not: null } : { gte: new Date((opts.now ?? new Date()).getTime() - days * 86400000) };
  const select = { id: true, qty: true, datePaid: true, totalPayout: true, trackingNumber: true, raw: true, orderLinks: { select: { id: true, orderId: true, quantity: true } } } as const;
  const fetch = (where: Prisma.BfmrReservationWhereInput) => prisma.bfmrReservation.findMany({ where, select });
  let rows: Awaited<ReturnType<typeof fetch>>;
  if (opts.orderIds) {
    // The connected set of these orders, however old (days is ignored): every reservation of the orders, every reservation in a
    // package (tracking number) they touch, and so on through the orders those reservations are linked to, until nothing new
    // joins. A sibling order's other packages are in, so the run reads each order and package exactly as a full sync does.
    const byId = new Map<number, Awaited<ReturnType<typeof fetch>>[number]>();
    const seenOrders = new Set<number>(), seenBoxes = new Set<string>();
    let orderFront = [...new Set(opts.orderIds)], boxFront: string[] = [];
    while (orderFront.length || boxFront.length) {
      orderFront.forEach(o => seenOrders.add(o)); boxFront.forEach(b => seenBoxes.add(b));
      const got = [
        ...(await Promise.all(chunkIds(orderFront).map(c => fetch({ userId, datePaid: { not: null }, orderLinks: { some: { orderId: { in: c } } } })))).flat(),
        ...(await Promise.all(chunkIds(boxFront).map(c => fetch({ userId, datePaid: { not: null }, trackingNumber: { in: c } })))).flat(),
      ];
      const nextOrders = new Set<number>(), nextBoxes = new Set<string>();
      for (const r of got) {
        if (byId.has(r.id)) continue;
        byId.set(r.id, r);
        if (r.trackingNumber && r.trackingNumber.trim() && !seenBoxes.has(r.trackingNumber)) nextBoxes.add(r.trackingNumber);
        for (const l of r.orderLinks) if (!seenOrders.has(l.orderId)) nextOrders.add(l.orderId);
      }
      orderFront = [...nextOrders]; boxFront = [...nextBoxes];
    }
    rows = [...byId.values()];
  } else {
    rows = await fetch({ userId, datePaid });
  }
  const rs: BfmrPaidRes[] = [];
  for (const r of rows) {
    let rawPaid: unknown = null, rawDay: string | null = null, weight: number | null = null;
    try {
      const j = r.raw ? JSON.parse(r.raw) as Record<string, unknown> : {};
      rawPaid = j.amount_paid; rawDay = dayOf(typeof j.date_paid === 'string' ? j.date_paid : null);
      const price = num(j.payout_price), got = num(j.qty_received);
      weight = price != null && got != null ? price * got : null;
    } catch { /* no raw */ }
    const day = rawDay ?? (r.datePaid ? r.datePaid.toISOString().slice(0, 10) : null);
    if (!day) continue;
    rs.push({ id: r.id, qty: r.qty, day, amountPaid: num(rawPaid), totalPayout: r.totalPayout, links: r.orderLinks, box: r.trackingNumber, weight });
  }
  return rs;
}
