// DB wiring for package capture and the BFMR submission DRY RUN. The decision
// logic is the pure lib/bfmrPackageMatch.ts. This file reads reservations and
// writes ONLY OrderPackage and BfmrDryRunLog rows. It must never import
// lib/bfmrWeb.ts or any BFMR client. It may also queue a detail-page re-read
// (lib/amazonVisitQueue.ts). After the evaluation, the capture hook
// hands the touched orders to lib/bfmrAutoSubmit.ts, which is the only place
// that may send anything (off / plan / on, see that file).
import { prisma } from '@/lib/db';
import type { ParsedPage } from '@/lib/amazonPageParse';
import type { PackageItem, ParsedPackage } from '@/lib/amazonPackages';
import { matchPackages, type PackageDecision, type PackageIn, type ReservationLineIn } from '@/lib/bfmrPackageMatch';
import { withoutOwnSubmission } from '@/lib/bfmrAutoSubmitPlan';
import { runAutoSubmit } from '@/lib/bfmrAutoSubmit';
import { mergePackage, toDryRunEntry, type StoredPackage } from '@/lib/orderPackages';
import { joinArchivedPackages } from '@/lib/packageJoin';
import { queueDetailVisit } from '@/lib/amazonVisitQueue';
import { orderNumbersAgree } from '@/lib/bfmrLinkGuard';
import { amazonAsins } from '@/lib/bfmrDealItems';

const digits = (s: string) => s.replace(/\D/g, '');

function parseItems(json: string): PackageItem[] {
  try { const v = JSON.parse(json); return Array.isArray(v) ? v as PackageItem[] : []; } catch { return []; }
}

/** Store packages (from a captured page or lib/packageJoin.ts) under the matching local orders. Returns the order ids touched. */
export async function savePackages(userId: number, orders: readonly { orderNumber: string; packages?: ParsedPackage[] }[]): Promise<number[]> {
  const withPkgs = orders.filter(o => o.packages && o.packages.length);
  if (!withPkgs.length) return [];
  const local = await prisma.order.findMany({
    where: { userId, platform: { in: ['Amazon', 'Walmart'] }, orderNumber: { in: withPkgs.map(o => o.orderNumber) } },
    select: { id: true, orderNumber: true },
  });
  const idByDigits = new Map(local.filter(o => o.orderNumber).map(o => [digits(o.orderNumber as string), o.id]));
  const touched: number[] = [];
  for (const o of withPkgs) {
    const orderId = idByDigits.get(digits(o.orderNumber));
    if (orderId == null) continue;
    for (const p of o.packages ?? []) {
      const t = p.trackingNumber.trim();
      const row = await prisma.orderPackage.findUnique({ where: { orderId_trackingNumber: { orderId, trackingNumber: t } } });
      const existing: StoredPackage | null = row
        ? { trackingNumber: row.trackingNumber, carrier: row.carrier, itemsKnown: row.itemsKnown, items: parseItems(row.itemsJson) }
        : null;
      const m = mergePackage(existing, { ...p, trackingNumber: t });
      const data = { carrier: m.carrier, itemsKnown: m.itemsKnown, itemsJson: JSON.stringify(m.items), source: p.source, capturedAt: new Date() };
      if (row) await prisma.orderPackage.update({ where: { id: row.id }, data });
      else await prisma.orderPackage.create({ data: { userId, orderId, trackingNumber: t, ...data } });
    }
    touched.push(orderId);
  }
  return touched;
}

export interface Evaluation {
  /** the stored packages evaluated, in the same order as `decisions` */
  packages: { id: number; orderId: number; orderNumber: string | null; trackingNumber: string }[];
  decisions: PackageDecision[];
  lines: ReservationLineIn[];
}

/**
 * Evaluate stored packages (for the given orders, or all when omitted) against
 * BFMR reservations. Read-only. With `excludeOwnSubmission`, each package is
 * judged as if its own recorded submission did not exist (used by the replay to
 * compare against what was submitted by hand).
 */
export async function evaluatePackages(userId: number, orderIds?: number[], opts: { excludeOwnSubmission?: boolean } = {}): Promise<Evaluation | null> {
  const pkgRows = await prisma.orderPackage.findMany({
    where: { userId, ...(orderIds ? { orderId: { in: orderIds } } : {}) },
    include: { order: { select: { orderNumber: true } } },
    orderBy: { id: 'asc' },
  });
  if (!pkgRows.length) return null;
  // Boxes shared with orders outside this batch must still be seen as shared.
  const trackings = [...new Set(pkgRows.map(p => p.trackingNumber))];
  const sharing = orderIds ? await prisma.orderPackage.findMany({
    where: { userId, trackingNumber: { in: trackings }, orderId: { notIn: orderIds } },
    include: { order: { select: { orderNumber: true } } },
  }) : [];
  const toIn = (p: (typeof pkgRows)[number]): PackageIn => ({
    orderId: p.orderId, orderNumber: p.order.orderNumber, trackingNumber: p.trackingNumber,
    itemsKnown: p.itemsKnown, items: parseItems(p.itemsJson),
  });
  const inputs = [...pkgRows, ...sharing].map(toIn);

  const resRows = await prisma.bfmrReservation.findMany({
    where: { userId },
    select: {
      id: true, reserveId: true, bfmrOrderId: true, itemName: true, dealTitle: true, qty: true, status: true, trackingNumber: true, raw: true,
      orderLinks: { select: { orderId: true, quantity: true, trackingNumber: true } },
      submittedShipments: { select: { qty: true, trackingNumber: true } },
    },
  });
  const lines: ReservationLineIn[] = resRows.map(r => ({
    id: r.id, reserveId: r.reserveId, bfmrOrderId: r.bfmrOrderId, itemName: r.itemName, dealTitle: r.dealTitle,
    asins: amazonAsins(r.raw), qty: r.qty, status: r.status, trackingNumber: r.trackingNumber,
    submitted: r.submittedShipments.map(s => ({ qty: s.qty, trackingNumber: s.trackingNumber })),
    links: r.orderLinks.map(l => ({ orderId: l.orderId, quantity: l.quantity, trackingNumber: l.trackingNumber })),
  }));

  const decisions = opts.excludeOwnSubmission
    ? pkgRows.map((p, k) => matchPackages(inputs, withoutOwnSubmission(lines, p.trackingNumber))[k])
    : matchPackages(inputs, lines).slice(0, pkgRows.length); // sharing rows only add context
  return {
    packages: pkgRows.map(p => ({ id: p.id, orderId: p.orderId, orderNumber: p.order.orderNumber, trackingNumber: p.trackingNumber })),
    decisions, lines,
  };
}

/** Log decisions that changed since the last logged one for that order + tracking. Returns the number of new rows. */
export async function logDecisions(userId: number, decisions: PackageDecision[]): Promise<number> {
  let logged = 0;
  for (const d of decisions) {
    const e = toDryRunEntry(d);
    const last = await prisma.bfmrDryRunLog.findFirst({
      where: { userId, orderId: e.orderId, trackingNumber: e.trackingNumber }, orderBy: { id: 'desc' }, select: { signature: true },
    });
    if (last?.signature === e.signature) continue;
    await prisma.bfmrDryRunLog.create({
      data: {
        userId, orderId: e.orderId, orderNumber: e.orderNumber, trackingNumber: e.trackingNumber, decision: e.decision,
        reason: e.reason, message: e.message, wouldSubmit: JSON.stringify(e.wouldSubmit), caveats: JSON.stringify(e.caveats), signature: e.signature,
      },
    });
    logged++;
  }
  return logged;
}

/** Re-join archived pages for orders whose stored packages still have unknown items. Returns the order ids filled. */
export async function fillUnknownPackages(userId: number): Promise<number[]> {
  const rows = await prisma.orderPackage.findMany({ where: { userId, itemsKnown: false }, select: { order: { select: { orderNumber: true } } } });
  const nums = rows.map(r => r.order.orderNumber).filter((n): n is string => !!n);
  return nums.length ? savePackages(userId, await joinArchivedPackages(userId, nums)) : [];
}

/** Evaluate and log what WOULD be submitted. Sends nothing anywhere. Returns the number of new log rows. */
export async function runDryRun(userId: number, orderIds?: number[]): Promise<number> {
  await fillUnknownPackages(userId);
  const ev = await evaluatePackages(userId, orderIds);
  return ev ? logDecisions(userId, ev.decisions) : 0;
}

const OPEN_RESERVATION = new Set(['purchased', 'reserved', 'shipped']);
const REREAD_GAP_MS = 6 * 3600_000;

/**
 * A tracking page came in for a BFMR order whose box contents are still unknown:
 * the detail page last read was from before it shipped, so read it again (at
 * most once per REREAD_GAP_MS per order) for lib/packageJoin.ts to join.
 */
async function rereadDetailForUnknown(userId: number, ev: Evaluation): Promise<void> {
  const orders = new Set<string>();
  ev.decisions.forEach((d, i) => {
    const p = ev.packages[i];
    if (d.decision !== 'manual' || d.reason !== 'items_unknown' || !p.orderNumber) return;
    if (ev.lines.some(l => OPEN_RESERVATION.has((l.status ?? '').toLowerCase().trim())
      && (l.links.some(k => k.orderId === p.orderId) || orderNumbersAgree(l.bfmrOrderId, p.orderNumber)))) orders.add(p.orderNumber);
  });
  for (const order of orders) {
    const recent = await prisma.amazonCapturePage.count({
      where: { userId, pageKind: 'detail', url: { contains: order }, createdAt: { gte: new Date(Date.now() - REREAD_GAP_MS) } },
    });
    if (!recent) await queueDetailVisit(userId, order);
  }
}

/**
 * Capture hook: never lets a package, dry-run or auto-submit failure break the
 * Amazon capture itself. After the evaluation, the touched orders go to the
 * guarded auto-submit (mode off / plan / on).
 */
export async function recordPackagesAndDryRun(userId: number, parsed: ParsedPage): Promise<void> {
  try {
    const touched = new Set(await savePackages(userId, parsed.orders));
    // Items come from the detail page, tracking numbers from the tracking page: join on a capture of either.
    if (parsed.kind !== 'orders') {
      for (const id of await savePackages(userId, await joinArchivedPackages(userId, parsed.orders.map(o => o.orderNumber)))) touched.add(id);
    }
    if (!touched.size) return;
    const ev = await evaluatePackages(userId, [...touched]);
    if (!ev) return;
    await logDecisions(userId, ev.decisions);
    if (parsed.kind === 'tracking') await rereadDetailForUnknown(userId, ev);
    await runAutoSubmit(userId, ev.decisions);
  } catch (e) {
    console.error('[bfmr-dry-run] package capture failed:', e);
  }
}

/**
 * Import hook for Walmart: `boxes` maps an order to the units in its one box (the page showed one shipment, one item
 * line and one tracking number). Same matcher, log and guarded auto-submit as an Amazon package; never throws.
 * shortcut: single-box Walmart orders only; split orders and other shops go by hand until their pages say what is in each box.
 */
export async function submitSingleBoxOrders(userId: number, boxes: ReadonlyMap<number, number>): Promise<void> {
  if (!boxes.size) return;
  try {
    const orders = await prisma.order.findMany({
      where: { userId, id: { in: [...boxes.keys()] }, platform: 'Walmart', buyer: { name: { contains: 'bfmr' } } },
      select: { id: true, orderNumber: true, itemDescription: true, trackingNumbers: true },
    });
    const touched = await savePackages(userId, orders.flatMap(o => {
      const tracking = (o.trackingNumbers ?? '').split(',').map(t => t.trim()).filter(Boolean);
      // The order may hold a second number from an earlier email or page: then it is not one box.
      if (!o.orderNumber || !o.itemDescription || tracking.length !== 1) return [];
      return [{ orderNumber: o.orderNumber, packages: [{ trackingNumber: tracking[0], items: [{ title: o.itemDescription, quantity: boxes.get(o.id)! }], source: 'detail' as const }] }];
    }));
    const ev = touched.length ? await evaluatePackages(userId, touched) : null;
    if (!ev) return;
    await logDecisions(userId, ev.decisions);
    await runAutoSubmit(userId, ev.decisions);
  } catch (e) {
    console.error('[bfmr-dry-run] single-box order failed:', e);
  }
}
