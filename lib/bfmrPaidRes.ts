// BFMR reservations with a paid date, read into the shape bfmrBatches takes (lib/groupPaymentDay.ts). Reads only.
import { prisma } from './db';
import { dayOf, type BfmrPaidRes } from './groupPaymentDay.ts';

export const BFMR_PAID_DAYS = 200;

// SQLite caps the bound values in one statement.
const chunkIds = <T>(xs: T[], n = 500): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

const num = (v: unknown): number | null => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/**
 * One user's reservations paid in the last `days` days (200 by default; null: all of them); with `orderIds`, instead only the reservations of the packages (tracking numbers) those orders are linked to, however old: day and amount_paid from the raw
 * JSON (date_paid, amount_paid), total_payout kept for a reservation without amount_paid, with the orders each is linked to.
 * Always the whole set for the period, never only some orders' reservations: a package's payment is split over all its items.
 */
export async function loadBfmrPaidRes(userId: number, opts: { now?: Date; days?: number | null; orderIds?: number[] } = {}): Promise<BfmrPaidRes[]> {
  const days = opts.days === undefined ? BFMR_PAID_DAYS : opts.days;
  const datePaid = days == null ? { not: null } : { gte: new Date((opts.now ?? new Date()).getTime() - days * 86400000) };
  const select = { id: true, qty: true, datePaid: true, totalPayout: true, trackingNumber: true, raw: true, orderLinks: { select: { id: true, orderId: true, quantity: true } } } as const;
  let rows;
  if (opts.orderIds) {
    // Only the packages of these orders (by tracking number), with every reservation in those packages, however old (days is ignored).
    const ids = [...new Set(opts.orderIds)];
    const own = (await Promise.all(chunkIds(ids).map(c => prisma.bfmrReservation.findMany({ where: { userId, datePaid: { not: null }, orderLinks: { some: { orderId: { in: c } } } }, select })))).flat();
    const boxes = [...new Set(own.map(r => r.trackingNumber).filter((t): t is string => !!t && !!t.trim()))];
    const sibs = (await Promise.all(chunkIds(boxes).map(c => prisma.bfmrReservation.findMany({ where: { userId, datePaid: { not: null }, trackingNumber: { in: c } }, select })))).flat();
    rows = [...new Map([...own, ...sibs].map(r => [r.id, r])).values()];
  } else {
    rows = await prisma.bfmrReservation.findMany({ where: { userId, datePaid }, select });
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
