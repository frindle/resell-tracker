import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { fetchScanItems, fetchNotCheckedInTracking } from '@/lib/bigsky';
import type { BigSkyScanItem } from '@/lib/bigsky';
import { NextRequest } from 'next/server';
import { normalizeTracking as normalize, splitGroupValue, groupPaymentDate, ordersForTracking, addPackageToOrder, type OrderScanTotal } from '@/lib/bigskyGroupSplit';
import { trackingFlagChange } from '@/lib/bigskyTrackingFlag';

interface SyncGroup {
  trackingNumber: string;
  items?: { itemName: string; lineTotal: number }[];
  salePrice: number;
  scanDate: string;
  paymentDate: string | null;
}

function groupScanItems(scanItems: BigSkyScanItem[]): SyncGroup[] {
  const map = new Map<string, SyncGroup>();
  const paid = new Map<string, { lineTotal: number; paymentDate: string | null }[]>();
  for (const item of scanItems) {
    const key = normalize(item.trackingNumber) || item.trackingNumber;
    if (!map.has(key)) {
      map.set(key, {
        trackingNumber: item.trackingNumber,
        items: [],
        salePrice: 0,
        scanDate: item.scanDate,
        paymentDate: item.paymentDate,
      });
    }
    const g = map.get(key)!;
    const lt = parseFloat(item.lineTotal) || 0;
    g.items!.push({ itemName: item.itemName, lineTotal: lt });
    g.salePrice += lt;
    paid.set(key, [...(paid.get(key) ?? []), { lineTotal: lt, paymentDate: item.paymentDate }]);
  }
  for (const [key, g] of map) g.paymentDate = groupPaymentDate(paid.get(key) ?? []);
  return Array.from(map.values());
}

export async function POST(req: NextRequest) {
  try {
  const sessionUid = await getSessionUserId();
  const uid = resolveExtensionUserId(req, sessionUid);

  const body = await req.json() as { groups?: SyncGroup[]; notCheckedInTracking?: string[]; fetch?: boolean };
  let groups: SyncGroup[] = Array.isArray(body.groups) ? body.groups : [];
  let notCheckedInRaw: string[] = Array.isArray(body.notCheckedInTracking) ? body.notCheckedInTracking : [];
  // Without BigSky's not-checked-in list (not sent, or its read failed) sent packages would look missing.
  let notCheckedInOk = Array.isArray(body.notCheckedInTracking);

  if (body.fetch === true && groups.length === 0) {
    const cookieRow = await getSetting(uid, 'bigsky_cookie');
    const cookie = cookieRow?.value?.trim();
    if (cookie) {
      const scanItems = await fetchScanItems(cookie, uid);
      groups = groupScanItems(scanItems);
      const nci = await fetchNotCheckedInTracking(cookie, uid).catch(() => null);
      notCheckedInOk = nci !== null;
      notCheckedInRaw = (nci ?? []).map(r => r.tracking);
    }
  }

  const notCheckedIn = new Set(notCheckedInRaw.map(normalize));

  const bigSkyBuyer = await prisma.buyer.findFirst({
    where: { name: 'BigSkyBuyers' },
  });

  const existing = await prisma.order.findMany({
    where: uid ? { userId: uid } : { userId: null },
    select: { id: true, trackingNumbers: true, itemDescription: true, salePrice: true, salePriceSynced: true, overdueAt: true, buyerId: true, trackingSubmittedToBg: true, bgCredited: true, bgExpectedPayout: true, bgPaidAmount: true },
  });

  // Build lookup: normalized tracking number → orders (one tracking can span multiple orders)
  const byTracking = new Map<string, (typeof existing[0])[]>();
  for (const o of existing) {
    if (!o.trackingNumbers) continue;
    for (const t of o.trackingNumbers.split(',').map(s => s.trim()).filter(Boolean)) {
      const norm = normalize(t);
      if (!norm) continue;
      if (!byTracking.has(norm)) byTracking.set(norm, []);
      byTracking.get(norm)!.push(o);
    }
  }

  const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
  let updated = 0;

  // Pass 1: what each order is owed across every package that matched it. A
  // package reported twice counts once; an order with several packages sums
  // them instead of keeping whichever group came last.
  const totals = new Map<number, OrderScanTotal>();
  for (const group of groups) {
    const normTracking = normalize(group.trackingNumber);
    const matches = ordersForTracking(byTracking, normTracking);
    if (matches.length === 0) continue;

    // One tracking number can span several orders: each gets its share of the
    // group's value, and an order that gets no share is left alone.
    const valueByOrderId = splitGroupValue(group.salePrice, group.items, matches);
    for (const [orderId, v] of valueByOrderId) {
      addPackageToOrder(totals, orderId, normTracking, v, group.paymentDate != null, group.scanDate);
    }
  }

  // Pass 2: one write per order.
  const byId = new Map(existing.map(o => [o.id, o]));
  for (const [orderId, t] of totals) {
    const match = byId.get(orderId);
    if (!match) continue;
    const orderValue = t.value;
    const isPaid = t.paid;
    const patch: Record<string, unknown> = {};

    // Track expected payout from scan data — update whenever the value changes
    if (match.bgExpectedPayout == null || Math.abs((match.bgExpectedPayout ?? 0) - orderValue) > 0.01) {
      patch.bgExpectedPayout = orderValue;
    }

    if (isPaid) {
      if (match.salePrice == null || !match.salePriceSynced) {
        patch.salePrice = orderValue;
        patch.salePriceSynced = true;
      }
      if (match.bgPaidAmount == null || Math.abs((match.bgPaidAmount ?? 0) - orderValue) > 0.01) {
        patch.bgPaidAmount = orderValue;
      }
      if (match.overdueAt) patch.overdueAt = null;
    } else if (!match.salePriceSynced) {
      // Pre-fill salePrice from scan so the user sees the expected value before payment
      if (match.salePrice == null) patch.salePrice = orderValue;
    }

    // Overdue goes by the oldest package still unpaid: an old package paid long ago
    // does not make a newly scanned one overdue.
    const scanDate = t.unpaidScanDate ? new Date(t.unpaidScanDate) : null;
    if (!isPaid && scanDate && scanDate < cutoff && !match.overdueAt) {
      patch.overdueAt = new Date();
    }

    if (t.scanDate && !match.bgCredited) patch.bgCredited = true;
    if (match.buyerId == null && bigSkyBuyer) patch.buyerId = bigSkyBuyer.id;

    if (Object.keys(patch).length > 0) {
      const result = await prisma.order.updateMany({ where: { id: match.id, locked: false }, data: patch });
      if (result.count) updated++;
    }
  }

  // Every number BigSky lists: scanned, or sent and waiting to be checked in. An order is marked sent only when BigSky
  // has all of its numbers, and a BigSky order marked sent goes back to the sweep when any of them is missing (a second
  // package added after the first was sent). See lib/bigskyTrackingFlag.ts.
  const knownByBigSky = new Set<string>([...notCheckedIn].filter(Boolean));
  for (const g of groups) {
    const n = normalize(g.trackingNumber);
    if (n) knownByBigSky.add(n);
  }
  const canClear = !!bigSkyBuyer && notCheckedInOk && knownByBigSky.size > 0;
  let confirmed = 0;
  let missing = 0;
  for (const o of existing) {
    const change = trackingFlagChange({ ...o, bigSky: !!bigSkyBuyer && o.buyerId === bigSkyBuyer.id }, knownByBigSky, canClear);
    if (!change) continue;
    const result = await prisma.order.updateMany({
      where: { id: o.id, locked: false },
      data: { trackingSubmittedToBg: change === 'confirm' },
    });
    if (!result.count) continue;
    if (change === 'confirm') confirmed++;
    else missing++;
  }

  return Response.json({ updated, confirmed, missing, total: groups.length });
  } catch (e) {
    reportRouteFailure('app/api/bigsky/sync-orders/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
