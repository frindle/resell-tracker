// BFMR reservations with a paid date, read into the shape bfmrBatches takes (lib/groupPaymentDay.ts). Reads only.
import { prisma } from './db';
import { dayOf, type BfmrPaidRes } from './groupPaymentDay.ts';

export const BFMR_PAID_DAYS = 200;

const num = (v: unknown): number | null => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/**
 * One user's reservations paid in the last `days` days (200 by default), optionally only those linked to `orderIds`: day and
 * amount_paid from the raw JSON (date_paid, amount_paid), total_payout kept for a reservation without amount_paid, with the
 * orders each is linked to.
 */
export async function loadBfmrPaidRes(userId: number, opts: { now?: Date; days?: number; orderIds?: number[] } = {}): Promise<BfmrPaidRes[]> {
  const since = new Date((opts.now ?? new Date()).getTime() - (opts.days ?? BFMR_PAID_DAYS) * 86400000);
  const rows = await prisma.bfmrReservation.findMany({
    where: { userId, datePaid: { gte: since }, ...(opts.orderIds ? { orderLinks: { some: { orderId: { in: opts.orderIds } } } } : {}) },
    select: { id: true, qty: true, datePaid: true, totalPayout: true, trackingNumber: true, raw: true, orderLinks: { select: { orderId: true, quantity: true } } },
  });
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
