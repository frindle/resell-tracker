// BFMR reservations with a paid date, read into the shape bfmrBatches takes (lib/groupPaymentDay.ts). Reads only.
import { prisma } from './db';
import type { Prisma } from '../app/generated/prisma/client';
import { dayOf, normBox, type BfmrPaidRes } from './groupPaymentDay.ts';

export const BFMR_PAID_DAYS = 200;

// SQLite caps the bound values in one statement.
const chunkIds = <T>(xs: T[], n = 500): T[][] => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

const num = (v: unknown): number | null => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/**
 * One user's reservations paid in the last `days` days (200 by default; null: all of them), day and amount_paid from the raw JSON
 * (date_paid, amount_paid), total_payout kept for a reservation without amount_paid, with the orders each is linked to. This alone is
 * the deposit matcher's and the stored payment days' input (lib/books/bank/payoutOrders.ts): it never grows past the window.
 * With `connected` (the sale-price run), the window's reservations only seed the run: it then reads the connected set an order scope
 * reads (their orders' other reservations, the packages those are in, and so on, however old). With `orderIds`, those orders seed it too
 * (alone, when `connected` is not set: an order scope). A package's payment is split over all its items, so a package is never read in part.
 */
export async function loadBfmrPaidRes(userId: number, opts: { now?: Date; days?: number | null; orderIds?: number[]; connected?: boolean } = {}): Promise<BfmrPaidRes[]> {
  const days = opts.days === undefined ? BFMR_PAID_DAYS : opts.days;
  const datePaid = days == null ? { not: null } : { gte: new Date((opts.now ?? new Date()).getTime() - days * 86400000) };
  const select = { id: true, qty: true, datePaid: true, totalPayout: true, trackingNumber: true, raw: true, orderLinks: { select: { id: true, orderId: true, quantity: true } } } as const;
  const fetch = (where: Prisma.BfmrReservationWhereInput) => prisma.bfmrReservation.findMany({ where, select });
  type Row = Awaited<ReturnType<typeof fetch>>[number];
  // The connected set, however old (days is ignored past the seeds): every reservation of the orders, every reservation in a
  // package (tracking number, trimmed and upper-cased as the grouping does) they touch, and so on through the orders those
  // reservations are linked to, until nothing new joins. Each round is one chunked query per 500 order ids and one per 500 reservation
  // ids of the packages; the package lookup itself is one query for the whole run (id and tracking number of the user's paid
  // reservations, matched in code because SQLite compares case-sensitively). Never one query per row.
  const closure = async (seeds: Row[], orderIds: number[]): Promise<Row[]> => {
    const byId = new Map<number, Row>();
    const seenOrders = new Set<number>(), seenBoxes = new Set<string>();
    let orderFront = new Set<number>(orderIds), boxFront = new Set<string>();
    let idsByBox: Map<string, number[]> | null = null;
    const take = (r: Row) => {
      if (byId.has(r.id)) return;
      byId.set(r.id, r);
      const box = normBox(r.trackingNumber);
      if (box && !seenBoxes.has(box)) boxFront.add(box);
      for (const l of r.orderLinks) if (!seenOrders.has(l.orderId)) orderFront.add(l.orderId);
    };
    seeds.forEach(take);
    while (orderFront.size || boxFront.size) {
      const oF = [...orderFront], bF = [...boxFront];
      oF.forEach(o => seenOrders.add(o)); bF.forEach(b => seenBoxes.add(b));
      orderFront = new Set(); boxFront = new Set();
      let boxIds: number[] = [];
      if (bF.length) {
        if (!idsByBox) {
          idsByBox = new Map();
          for (const t of await prisma.bfmrReservation.findMany({ where: { userId, datePaid: { not: null }, trackingNumber: { not: null } }, select: { id: true, trackingNumber: true } })) {
            const k = normBox(t.trackingNumber);
            if (k) (idsByBox.get(k) ?? idsByBox.set(k, []).get(k)!).push(t.id);
          }
        }
        boxIds = [...new Set(bF.flatMap(b => idsByBox!.get(b) ?? []))].filter(id => !byId.has(id));
      }
      const got = [
        ...(await Promise.all(chunkIds(oF).map(c => fetch({ userId, datePaid: { not: null }, orderLinks: { some: { orderId: { in: c } } } })))).flat(),
        ...(await Promise.all(chunkIds(boxIds).map(c => fetch({ userId, id: { in: c } })))).flat(),
      ];
      got.forEach(take);
    }
    return [...byId.values()];
  };
  let rows: Row[];
  if (opts.connected || opts.orderIds) rows = await closure(opts.connected ? await fetch({ userId, datePaid }) : [], [...new Set(opts.orderIds ?? [])]);
  else rows = await fetch({ userId, datePaid });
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
