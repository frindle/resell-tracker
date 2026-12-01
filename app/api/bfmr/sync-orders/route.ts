import { prisma, getSetting } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import type { TrackerItem } from '@/lib/bfmr';
import { getShipmentStatus, deriveBfmrStatus, BFMR_STATUS_RANK, computeBfmrPaidRollup } from '@/lib/bfmr';
import { NextRequest } from 'next/server';
import { createOrderOnce } from '@/lib/orderCreateOnce';
import { getReturnableLines, recalcAfterReturnChange } from '@/lib/orderReturns';
import { bfmrSyncBuyerMismatch } from '@/lib/buyerMismatch';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { dropOffOrderTracking } from '@/lib/offOrderTracking';
import { pickByItem } from '@/lib/itemMatch';
import { lockedOrderFill } from '@/lib/lockedOrderFill';

function normalize(n: string | null | undefined): string {
  return (n ?? '').replace(/\D/g, '');
}
function parseMoney(v: unknown): number | null {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

export async function POST(req: NextRequest) {
  const sessionUid = await getSessionUserId();
  // Non-session callers (extension, in-process auto-sync scheduler) pass
  // the user via header — same pattern as the CC sync route. The header
  // claim is only trusted if it correlates to EXTENSION_SHARED_SECRET
  // (when configured) — otherwise any LAN caller could impersonate an
  // arbitrary userId just by setting the header.
  const uid = resolveExtensionUserId(req, sessionUid);

  const body = await req.json().catch(() => null) as { items: TrackerItem[]; force?: boolean; fetch?: boolean } | null;
  if (!body) return new Response('Invalid or empty request body', { status: 400 });
  let items: TrackerItem[] = Array.isArray(body.items) ? body.items : [];
  const force = body.force ?? false;

  // fetch:true → pull tracker items server-side (the UI normally fetches
  // them via /api/bfmr/tracker and posts them in; the scheduler has no
  // browser, so the route does it itself with the stored API creds).
  if (items.length === 0 && body.fetch === true) {
    const [k, s] = await Promise.all([
      getSetting(uid, 'bfmr_api_key'),
      getSetting(uid, 'bfmr_api_secret'),
    ]);
    if (k?.value && s?.value) {
      const { getMyTrackerAll } = await import('@/lib/bfmr');
      const end = new Date().toISOString().slice(0, 10);
      const start = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      try {
        items = await getMyTrackerAll(
          { apiKey: k.value, apiSecret: s.value },
          { quick_filter: 'all', page_size: 200, start_date: start, end_date: end },
        );
      } catch (e) {
        // BFMR API error (bad/expired key, 5xx, or 30s timeout) — surface as
        // 502 like the sibling tracker route instead of an uncaught 500.
        return new Response(`BFMR fetch failed: ${String(e)}`, { status: 502 });
      }
    }
  }

  // Load BFMR credentials for shipment status checks on processed transition
  const [apiKeySetting, apiSecretSetting, syncStartSetting] = await Promise.all([
    getSetting(uid, 'bfmr_api_key'),
    getSetting(uid, 'bfmr_api_secret'),
    getSetting(uid, 'bfmr_sync_start_date'),
  ]);
  const bfmrCreds = apiKeySetting?.value && apiSecretSetting?.value
    ? { apiKey: apiKeySetting.value, apiSecret: apiSecretSetting.value }
    : null;
  const syncStartCutoff = syncStartSetting?.value ? new Date(syncStartSetting.value) : null;

  const PAID_STATUSES = new Set(['paid', 'payment_sent', 'complete', 'completed']);
  const RECEIVED_STATUSES = new Set(['pkg received', 'received', 'processed']);
  const IMPORT_STATUSES = new Set(['paid', 'payment_sent', 'complete', 'completed', 'pkg received', 'received', 'processed', 'shipped', 'purchased']);
  const IGNORE_STATUSES = new Set(['cancelled', 'returned', 'return', 'set_aside', 'closed']);

  // Items with an order number, plus items with only a tracking number (no order_id)
  // — the no-order-id items get attached to groups via tracking number merge below
  const withOrderNo = items.filter(i => i.order_id);
  const trackingOnlyItems = items.filter(i => !i.order_id && i.tracking_number);

  // Find BFMR buyer for auto-assignment
  const bfmrBuyer = await prisma.buyer.findFirst({
    where: { name: { contains: 'BFMR' } },
  });

  // Load skip list
  const skipList = await prisma.bfmrSkip.findMany({ select: { orderNumber: true } });
  const skipSet = new Set(skipList.map(s => normalize(s.orderNumber)));

  // Fetch existing orders for this user
  const existing = await prisma.order.findMany({
    where: uid ? { userId: uid } : { userId: null },
    select: { id: true, orderNumber: true, itemDescription: true, trackingNumbers: true, trackingValues: true, salePrice: true, salePriceSynced: true, bgExpectedPayout: true, bgPaidAmount: true, bgCredited: true, buyerId: true, buyerMismatch: true, buyer: { select: { name: true } }, overdueAt: true, lost: true, bfmrReceived: true, groupReferenceId: true, bfmrStatus: true, bfmrRejectedItems: true, locked: true },
  });
  // groupReferenceId override takes priority over orderNumber for matching
  const existingByNorm = new Map(
    existing.filter(o => normalize(o.orderNumber)).map(o => [normalize(o.orderNumber!), o])
  );
  for (const o of existing) {
    const overrideNorm = normalize(o.groupReferenceId);
    if (overrideNorm) existingByNorm.set(overrideNorm, o);
  }
  // Also build tracking lookup
  const existingByTracking = new Map<string, typeof existing[0]>();
  for (const o of existing) {
    if (!o.trackingNumbers) continue;
    for (const t of o.trackingNumbers.split(',').map(s => s.trim()).filter(Boolean)) {
      existingByTracking.set(normalize(t), o);
    }
  }

  // Group items by order number — same order can have multiple shipments
  const grouped = new Map<string, TrackerItem[]>();
  for (const item of withOrderNo) {
    const norm = normalize(item.order_id as string);
    if (!grouped.has(norm)) grouped.set(norm, []);
    grouped.get(norm)!.push(item);
  }

  // Merge groups that share a tracking number only when NEITHER group has a direct
  // order number match in the DB — meaning they're truly the same order split across
  // BFMR entries. If either group already has a matched DB order, the tracking is shared
  // between two distinct real orders and they must stay separate.
  const trackingToGroupKey = new Map<string, string>();
  // Every group carrying a tracking (one box can ship several orders, 759/772).
  const trackingToGroupKeys = new Map<string, string[]>();
  const mergedGroupKeys = new Set<string>();
  for (const [norm, group] of grouped) {
    for (const item of group) {
      const t = normalize(item.tracking_number as string);
      if (!t) continue;
      const keys = trackingToGroupKeys.get(t);
      if (!keys) trackingToGroupKeys.set(t, [norm]);
      else if (!keys.includes(norm)) keys.push(norm);
      const existing = trackingToGroupKey.get(t);
      if (existing && existing !== norm) {
        const hasOwnMatch = existingByNorm.has(norm);
        const existingHasDirect = existingByNorm.has(existing);
        // Only merge when neither group has its own DB order — shared tracking across
        // two real orders (each with a DB match) must never be collapsed into one group.
        if (!hasOwnMatch && !existingHasDirect) {
          grouped.get(existing)!.push(...group);
          mergedGroupKeys.add(norm);
        }
      } else {
        trackingToGroupKey.set(t, norm);
      }
    }
  }
  for (const key of mergedGroupKeys) grouped.delete(key);

  // Pre-compute which tracking numbers are "claimed" by groups that have a direct DB
  // match. When another group (with no DB match) falls back to orderByTracking, it must
  // not steal an order whose tracking already belongs to a matched group — that would
  // corrupt the matched order's financial fields with the wrong group's payout.
  const claimedTrackings = new Set<string>();
  for (const [norm, group] of grouped) {
    if (!existingByNorm.has(norm)) continue;
    for (const item of group) {
      const t = normalize(item.tracking_number as string);
      if (t) claimedTrackings.add(t);
    }
  }

  // Fold tracking-only items (no order_id) into any group sharing their tracking number.
  // If no matching group exists, create a standalone group keyed by tracking number
  // so they can still match an existing order via tracking lookup.
  for (const item of trackingOnlyItems) {
    const t = normalize(item.tracking_number as string);
    if (!t) continue;
    const candidates = (trackingToGroupKeys.get(t) ?? []).filter(k => grouped.has(k));
    let groupKey = trackingToGroupKey.get(t);
    if (candidates.length > 1) {
      // The item name picks the order; when it can't, keep the previous
      // first-group choice rather than change behaviour.
      groupKey = pickByItem(candidates, String(item.name ?? ''), k => existingByNorm.get(k)?.itemDescription) ?? groupKey;
    }
    if (groupKey && grouped.has(groupKey)) {
      // Skip if this tracking number already appears in the group with an active (non-ignored) status —
      // the order-level entry already has the rolled-up payout and adding this shipment entry would double-count.
      // But if the existing item is a return/cancelled, still add the paid tracking-only item
      // since the return contributes $0 to payout and we'd lose the legitimate paid amount.
      const group = grouped.get(groupKey)!;
      const activeWithSameTracking = group.filter(gi =>
        normalize(gi.tracking_number as string) === t &&
        !IGNORE_STATUSES.has(String(gi.status ?? '').toLowerCase())
      );
      // Skip only if this looks like a duplicate: exactly one active item exists with the
      // same tracking AND the same payout (BG-style rollup entries). If multiple active items
      // already exist, this is an additional item (e.g. extra check-in) and should be counted.
      const isDuplicate = activeWithSameTracking.length === 1 &&
        Math.abs((parseMoney(activeWithSameTracking[0].total_payout) ?? 0) - (parseMoney(item.total_payout) ?? 0)) < 0.01;
      if (isDuplicate) continue;
      group.push(item);
    } else {
      // Standalone tracking-only group — can match an existing order by tracking
      const standaloneKey = `tracking:${t}`;
      if (!grouped.has(standaloneKey)) grouped.set(standaloneKey, []);
      grouped.get(standaloneKey)!.push(item);
    }
  }

  let updated = 0;
  let unmatched = 0;
  let created = 0;
  const newAmazonOrderNumbers: string[] = [];

  for (const [norm, group] of grouped) {
    // Status per item is derived from BFMR's authoritative date/count fields
    // (deriveBfmrStatus) rather than the lagging `status` string. STATUS_RANK
    // follows the real lifecycle: purchased < shipped < pkg received <
    // processed < paid.
    const STATUS_RANK = BFMR_STATUS_RANK;
    const dstat = (i: TrackerItem) => deriveBfmrStatus(i);
    // Best (most-advanced) item drives the money logic — an order's payout is
    // recognized as soon as any shipment is paid.
    const bestItem = group.reduce((a, b) => (STATUS_RANK[dstat(b)] ?? 0) > (STATUS_RANK[dstat(a)] ?? 0) ? b : a);
    const status = dstat(bestItem);
    const bfmrTrackings = [...new Set(group.map(i => i.tracking_number).filter(Boolean))];
    // Skip trackings claimed by a group that already has its own direct DB match —
    // those belong to a different real order sharing the same tracking number.
    const orderByTracking = bfmrTrackings
      .filter(t => !claimedTrackings.has(normalize(t as string)))
      .map(t => existingByTracking.get(normalize(t as string)))
      .find(Boolean);
    const order = existingByNorm.get(norm) ?? orderByTracking;
    // A tracker on a tracking the matched order never had is not this order's
    // money (order 943: stale duplicate tracker doubled the payout).
    const activeItems = dropOffOrderTracking(
      group.filter(i => !IGNORE_STATUSES.has(dstat(i))),
      order?.trackingNumbers,
      i => i.tracking_number as string | null,
    );
    // Least-advanced active item drives the ORDER BADGE, so the order doesn't
    // read "Processed" while any item is still merely shipped. Counts feed the
    // "Partially Processed (N of M)" badge on the list.
    const activeDerived = activeItems.map(dstat);
    const laggardStatus = activeDerived.length
      ? activeDerived.reduce((lo, s) => ((STATUS_RANK[s] ?? 0) < (STATUS_RANK[lo] ?? 0) ? s : lo), activeDerived[0])
      : status;
    const totalPayoutRaw = activeItems.reduce((sum, i) => sum + (parseMoney(i.total_payout) ?? 0), 0);
    const totalPayout = activeItems.length > 0 ? totalPayoutRaw : null;
    // Per-tracking payout map — only meaningful for split orders (>1 tracking)
    const perTrackingPayout: Record<string, number> = {};
    if (bfmrTrackings.length > 1) {
      for (const item of activeItems) {
        const t = item.tracking_number as string | null;
        const payout = parseMoney(item.total_payout);
        if (t && payout != null) perTrackingPayout[t] = (perTrackingPayout[t] ?? 0) + payout;
      }
    }

    if (!order) {
      // Apply sync start date filter only when creating new orders
      const reservedAtDate = bestItem.reserved_at ? new Date(String(bestItem.reserved_at)) : null;
      const beforeCutoff = syncStartCutoff && reservedAtDate && reservedAtDate < syncStartCutoff;
      // Tracking-only groups (no order_id anywhere) exist purely to MATCH an
      // existing order by tracking number — never create from them, or we
      // mint junk "#null" orders from BFMR return/leftover rows.
      const hasRealOrderId = group.some(i => i.order_id);
      // A group where every item sits in a terminal state (returned/cancelled/
      // closed) is dead — don't import it even if one item's lifecycle fields
      // would derive an active-looking status.
      const allItemsIgnored = group.every(i => IGNORE_STATUSES.has(dstat(i)));
      if (hasRealOrderId && !allItemsIgnored && IMPORT_STATUSES.has(status) && !IGNORE_STATUSES.has(status) && !skipSet.has(norm) && !beforeCutoff) {
        const isPaid = PAID_STATUSES.has(status);
        const isReceivedNew = RECEIVED_STATUSES.has(status);
        const isAmazonOrder = /^\d{3}-\d{7}-\d{7}$/.test(String(bestItem.order_id));
        const reservedAt = reservedAtDate ?? new Date();
        const trackingNums = [...new Set(group.map(i => i.tracking_number).filter(Boolean))].join(', ');
        if (isAmazonOrder) newAmazonOrderNumbers.push(String(bestItem.order_id));
        // Another import or sync may have created this order since `order` was
        // looked up; re-check under the shared lock so it is never inserted twice.
        const { created: madeNow } = await createOrderOnce(
          () => prisma.order.findFirst({ where: { userId: uid, orderNumber: String(bestItem.order_id) }, select: { id: true } }),
          () => prisma.order.create({
          data: {
            userId: uid,
            platform: isAmazonOrder ? 'Amazon' : 'Other',
            orderNumber: String(bestItem.order_id),
            orderDate: reservedAt,
            itemDescription: String(bestItem.item_name ?? bestItem.deal_title ?? ''),
            cost: 0,
            trackingNumbers: trackingNums || null,
            trackingValues: Object.keys(perTrackingPayout).length > 1 ? JSON.stringify(perTrackingPayout) : null,
            buyerId: bfmrBuyer?.id ?? null,
            salePrice: totalPayout ?? null,
            salePriceSynced: isPaid,
            locked: isPaid,
            bgExpectedPayout: totalPayout,
            bfmrReceived: isPaid || isReceivedNew,
            bfmrStatus: laggardStatus,
            notes: 'Imported from BFMR – add cost, card, and shipping info',
          },
        }),
        );
        if (madeNow) created++;
      } else {
        unmatched++;
      }
      continue;
    }

    const isPaid = PAID_STATUSES.has(status);
    const isReceived = RECEIVED_STATUSES.has(status);
    // Split shipments pay per leg: lock / mark synced only when EVERY active
    // leg is paid, and record the sum of the legs actually paid (not the full
    // expectation) as bgPaidAmount. Order 900 regressed on this — one paid leg
    // ($1893) + one still-shipped leg ($631) locked the order at $2524 "paid".
    const rollup = computeBfmrPaidRollup(
      activeItems,
      (i) => PAID_STATUSES.has(dstat(i)),
      (i) => parseMoney(i.total_payout),
    );

    const receivedAt = bestItem.date_processed ? new Date(String(bestItem.date_processed)) : null;
    const isOverdue = isReceived && receivedAt != null &&
      Date.now() - receivedAt.getTime() > 14 * 24 * 60 * 60 * 1000 &&
      !isPaid;

    if (order.lost) continue;

    const patch: Record<string, unknown> = {};
    const buyerName = (order.buyer as { name?: string } | null)?.name ?? '';
    // Payout fields belong to the assigned group's own sync: a BFMR
    // reservation for an order later sent to another group must not write
    // its payout onto it (order 952: BFMR $531 vs BuyingGroup's $537).
    const ownsPayout = bfmrOwnsPayout(buyerName);

    // Update bgExpectedPayout when it changes — but once the order is paid, preserve the
    // original expectation so a reduced payout (e.g. BFMR short-pays by $5) stays flagged.
    if (ownsPayout && totalPayout != null && (force || order.bgExpectedPayout == null || (!order.salePriceSynced && Math.abs((order.bgExpectedPayout ?? 0) - totalPayout) > 0.01))) {
      patch.bgExpectedPayout = totalPayout;
    }
    if (ownsPayout && isPaid && totalPayout != null) {
      // Always update salePrice to actual paid amount so P&L is accurate
      if (force || order.salePrice == null || Math.abs((order.salePrice ?? 0) - totalPayout) > 0.01) patch.salePrice = totalPayout;
      // Lock / mark synced only when EVERY active leg is paid — a partially-paid
      // split order must stay editable and not claim the full sum as received.
      if (rollup.allPaid) {
        // Always correct bgPaidAmount when it differs — stale values from before
        // return/double-count fixes must be cleared even when salePriceSynced=true.
        if (force || !order.salePriceSynced) patch.salePriceSynced = true;
        patch.locked = true;
      }
      // Only defer to BG receipt sync (bgCredited) for non-BFMR orders.
      // For BFMR-assigned orders, FMRB sync is always authoritative for bgPaidAmount.
      const orderBuyerName = (order.buyer as { name?: string } | null)?.name ?? '';
      const orderIsBfmr = /bfmr/i.test(orderBuyerName);
      if (orderIsBfmr || !order.bgCredited || force) {
        // Record only the legs actually paid, not the full expectation.
        const paidPayout = rollup.paidPayout ?? 0;
        if (force || order.bgPaidAmount == null || Math.abs((order.bgPaidAmount ?? 0) - paidPayout) > 0.01) {
          patch.bgPaidAmount = paidPayout;
        }
      }
    } else if (ownsPayout && totalPayout != null && (force || order.salePrice == null)) {
      patch.salePrice = totalPayout;
    }
    if ((isPaid || isReceived) && !order.bfmrReceived) patch.bfmrReceived = true;
    if (laggardStatus !== order.bfmrStatus) patch.bfmrStatus = laggardStatus;
    if ((isPaid || isReceived) && order.overdueAt) patch.overdueAt = null;
    if (isOverdue && !order.salePriceSynced && !order.overdueAt) patch.overdueAt = new Date();
    if (order.buyerId == null && bfmrBuyer) patch.buyerId = bfmrBuyer.id;
    // Flag if assigned buyer looks like a BG (BigSkyBuyers) group but BFMR has
    // received or paid for it. A "purchased" tracker row alone is just the
    // original BFMR reservation of an order later moved to BG (order 967).
    const mismatch = bfmrSyncBuyerMismatch(buyerName, isPaid || isReceived, !!order.buyerMismatch);
    if (mismatch !== undefined) patch.buyerMismatch = mismatch;
    const bfmrTracking = [...new Set(group.map(i => i.tracking_number).filter(Boolean))].join(', ');
    if (bfmrTracking && !order.trackingNumbers) patch.trackingNumbers = bfmrTracking;
    // Auto-assign per-tracking values from BFMR payouts on split shipments
    if (Object.keys(perTrackingPayout).length > 1) {
      const existing = (() => { try { return JSON.parse(order.trackingValues ?? '{}'); } catch { return {}; } })();
      const merged = { ...perTrackingPayout, ...existing }; // don't overwrite manual edits
      patch.trackingValues = JSON.stringify(merged);
    }

    // On transition to fully processed (every item processed), fetch shipment
    // status to check for rejected items. Gated on the laggard so it fires
    // once the whole order processes, not on the first item.
    const transitioningToProcessed = laggardStatus === 'processed' && order.bfmrStatus !== 'processed';
    if (transitioningToProcessed && bfmrCreds) {
      const trackingsToCheck = [...new Set(group.map(i => i.tracking_number).filter(Boolean))] as string[];
      const rejected: { name: string; reason: string }[] = [];
      const shipResults = await Promise.all(trackingsToCheck.map(async t => {
        try {
          return await getShipmentStatus(bfmrCreds, t) as Array<Record<string, unknown>>;
        } catch {
          return []; // don't fail sync if shipment check fails
        }
      }));
      for (const shipData of shipResults) {
        for (const shipment of shipData) {
          const rejItems = shipment.rejected_items as Array<Record<string, unknown>> | undefined;
          if (rejItems?.length) {
            for (const item of rejItems) {
              const reasons = Array.isArray(item.issue_with_reason) ? item.issue_with_reason.join(', ') : String(item.issue_with_reason ?? '');
              rejected.push({ name: String(item.name ?? ''), reason: reasons });
            }
          }
        }
      }
      if (rejected.length > 0) patch.bfmrRejectedItems = JSON.stringify(rejected);
    }

    let salePriceWasPatched = false;
    if (Object.keys(patch).length > 0) {
      const result = await prisma.order.updateMany({ where: { id: order.id, locked: false }, data: patch });
      if (result.count) {
        updated++;
        salePriceWasPatched = patch.salePrice != null;
      } else if (order.locked) {
        const fill = lockedOrderFill(order, patch, s => (s ? BFMR_STATUS_RANK[s] ?? 0 : 0));
        if (Object.keys(fill).length > 0) {
          await prisma.order.update({ where: { id: order.id }, data: fill });
          updated++;
        }
      }
    }

    // BFMR reported returned items for this order: record them as OrderReturn
    // rows so the units drop out of the sold count and the cost basis, instead
    // of silently ignoring the return rows. (`bfmrRejectedItems` is a
    // different upstream signal — rejected at processing, not returned.)
    //
    // MUST run after the patch above is written: recalcAfterReturnChange
    // writes the netted-down salePrice, and the patch may carry BFMR's full
    // totalPayout for the same field — doing this first would let the patch
    // clobber the proration on the very first sync that sees the return.
    //
    // Idempotent by "the order has no return rows at all": returned items stay
    // returned on every subsequent sync, so re-deriving would stack duplicates,
    // and once the user has touched returns by hand their numbers win.
    const returnedItemCount = group.filter(i => {
      const st = String(i.status ?? '').toLowerCase();
      return st === 'returned' || st === 'return';
    }).length;
    if (returnedItemCount > 0 && !order.locked && await prisma.orderReturn.count({ where: { orderId: order.id } }) === 0) {
      let left = returnedItemCount;
      for (const line of await getReturnableLines(order.id)) {
        if (left <= 0) break;
        const quantity = Math.min(left, line.quantity - line.returnedQuantity);
        if (quantity <= 0) continue;
        await prisma.orderReturn.create({
          data: {
            orderId: order.id,
            bfmrLinkId: line.bfmrLinkId,
            commitmentLinkId: line.commitmentLinkId,
            itemName: line.itemName,
            trackingNumber: line.trackingNumber,
            quantity,
            status: 'requested',
            requestedAt: new Date(),
            notes: 'Auto-recorded from BFMR sync (item reported returned)',
          },
        });
        left -= quantity;
      }
      await recalcAfterReturnChange(order.id);
    }

    // Re-net salePrice when the patch above overwrote it on an order that
    // already has returns.
    //
    // The patch writes BFMR's FULL totalPayout to salePrice whenever it differs
    // ("always update salePrice to actual paid amount so P&L is accurate").
    // That is correct for an order with no returns and WRONG for one with them:
    // it discards the netted-down proration recalcAfterReturnChange wrote. The
    // block above cannot repair it, because its `count === 0` guard is false the
    // moment any return row exists -- so the recalc runs on the FIRST sync that
    // sees a return and never again.
    //
    // Real case, order 832 (3 units, 1 returned): a hand-recorded return netted
    // salePrice to 584 (= 876 x 2/3, still visible in bgExpectedPayout). The
    // sync that marked the order paid then wrote salePrice=876 AND locked=true
    // in the same patch, and nothing re-netted it. bgExpectedPayout kept the
    // right number while salePrice kept the wrong one.
    //
    // Ordering matters: this must run AFTER the patch is written, for the same
    // reason the block above does. recalcAfterReturnChange deliberately carries
    // no `locked: false` guard (see lib/orderReturns.ts), which is what lets it
    // correct an order the patch just locked in this very iteration.
    if (salePriceWasPatched
        && await prisma.orderReturn.count({ where: { orderId: order.id } }) > 0) {
      await recalcAfterReturnChange(order.id);
    }
  }

  // Backfill: check shipment status for processed orders that never had rejection data captured
  if (bfmrCreds) {
    const needsCheck = await prisma.order.findMany({
      where: {
        ...(uid ? { userId: uid } : { userId: null }),
        bfmrStatus: 'processed',
        bfmrRejectedItems: null,
        trackingNumbers: { not: null },
      },
      select: { id: true, trackingNumbers: true },
    });
    // Orders (and, within an order, tracking numbers) are independent —
    // fetch all shipment statuses concurrently instead of one at a time.
    await Promise.all(needsCheck.map(async o => {
      if (!o.trackingNumbers) return;
      const trackings = o.trackingNumbers.split(',').map(s => s.trim()).filter(Boolean);
      const rejected: { name: string; reason: string }[] = [];
      const shipResults = await Promise.all(trackings.map(async t => {
        try {
          return await getShipmentStatus(bfmrCreds, t) as Array<Record<string, unknown>>;
        } catch {
          return []; // don't fail sync
        }
      }));
      for (const shipData of shipResults) {
        for (const shipment of shipData) {
          const rejItems = shipment.rejected_items as Array<Record<string, unknown>> | undefined;
          if (rejItems?.length) {
            for (const item of rejItems) {
              const reasons = Array.isArray(item.issue_with_reason) ? item.issue_with_reason.join(', ') : String(item.issue_with_reason ?? '');
              rejected.push({ name: String(item.name ?? ''), reason: reasons });
            }
          }
        }
      }
      // Store result either way — empty array means "checked, no rejections", so we use a sentinel
      await prisma.order.updateMany({
        where: { id: o.id, locked: false },
        data: { bfmrRejectedItems: rejected.length > 0 ? JSON.stringify(rejected) : '[]' },
      });
    }));
  }

  // Queue targeted Amazon order scrape for newly imported Amazon orders (dedup).
  // A pending command may already exist from a prior sync that the
  // browser extension hasn't picked up yet — merge new order numbers into its
  // payload instead of skipping creation outright, or they'd be dropped
  // and never scraped.
  if (newAmazonOrderNumbers.length > 0) {
    const pendingCmd = await prisma.extensionCommand.findFirst({
      where: { type: 'SYNC_AMAZON_ORDER', status: 'pending', targetBrowser: AMAZON_EXTENSION_TARGET },
    });
    if (!pendingCmd) {
      await prisma.extensionCommand.create({
        data: { type: 'SYNC_AMAZON_ORDER', payload: JSON.stringify({ orderNumbers: newAmazonOrderNumbers }), targetBrowser: AMAZON_EXTENSION_TARGET },
      });
    } else {
      const existing = JSON.parse(pendingCmd.payload ?? '{}') as { orderNumbers?: string[] };
      const merged = Array.from(new Set([...(existing.orderNumbers ?? []), ...newAmazonOrderNumbers]));
      await prisma.extensionCommand.update({
        where: { id: pendingCmd.id },
        data: { payload: JSON.stringify({ orderNumbers: merged }) },
      });
    }
  }

  return Response.json({ updated, created, unmatched, total: items.length, withOrderNo: withOrderNo.length });
}
