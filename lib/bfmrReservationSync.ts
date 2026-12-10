import { prisma, getSetting } from '@/lib/db';
import { getMyTracker, getMyTrackerAll, getActiveReservations, deriveBfmrStatus, type TrackerFilter } from '@/lib/bfmr';
import { getWebTrackerRows, WEB_BACKFILL_FETCH } from '@/lib/bfmrWeb';
import { normalizeBfmrTimestamp, normalizeBackfillLocal, resolveTrackerBackfill, resolveStaleReservationLinkMigrations } from '@/lib/bfmrJoin';
import { autoLinkBfmrReservations } from '@/lib/bfmrAutoLink';
import { findStaleBfmrLinkValues } from '@/lib/bfmrSalePrice';
import { reservationLineKey } from '@/lib/bfmrReservationLineKey';
import { resolveBfmrSyncPlan, isFullPullScope } from '@/lib/bfmrSyncScope';
import { scopeForSyncTrigger } from '@/lib/bfmrSyncTrigger';
import { vanishedOrderIds, itemsForOrder, vanishedLookupFilter } from '@/lib/bfmrVanished';
import { planLineKeyAdoptions, staleReservedRowIds } from '@/lib/bfmrLineKeyAdopt';
import { recordBfmrPaymentGroups } from '@/lib/bfmrPaymentGroups';
import { isRestWrites, shouldRunWebBackfill } from '@/lib/bfmrTransport';
import { ghostReservedRowIds, planGhostResolution, activeReserveIds, NOT_RESERVED_STATUS } from '@/lib/bfmrReservationHealth';

function parseMoney(v: unknown): number | null {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

// Sync the user's BFMR reservations. Shared by the sync route and the import's
// pre-match refresh (trigger 'order-open': the narrow pull, no web backfill).
export async function syncBfmrReservations(uid: number, req: Request | null, trigger?: unknown): Promise<Response> {
  const [apiKeySetting, apiSecretSetting] = await Promise.all([
    getSetting(uid, 'bfmr_api_key'),
    getSetting(uid, 'bfmr_api_secret'),
  ]);
  if (!apiKeySetting?.value || !apiSecretSetting?.value) {
    return Response.json({ error: 'BFMR API credentials not configured' }, { status: 400 });
  }
  const creds = { apiKey: apiKeySetting.value, apiSecret: apiSecretSetting.value };

  // quick_filter's bucket coverage is undocumented and has already missed
  // reservations twice: 'action_needed' was missing entirely until added
  // 2026-07-31, and even with all 5 buckets below, a 'Purchased / Enter
  // tracking' reservation (confirmed live against BFMR's own portal,
  // 2026-08-23) was still invisible to every one of them, leaving its
  // myTrackerId permanently null no matter how many times sync ran.
  // BFMR's docs confirm quick_filter is ignored whenever status is set, so
  // one pass using the complete status enum (from BFMR's own spec) has no
  // bucket-semantics gap left to hit.
  const body = (req ? await req.json().catch(() => null) : { trigger }) as { trigger?: unknown; webRows?: unknown } | null;
  const sidecarWebRows = Array.isArray(body?.webRows)
    ? (body.webRows.filter((r: unknown) => r !== null && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown>[])
    : null;
  const syncScope = scopeForSyncTrigger(body?.trigger);
  const plan = resolveBfmrSyncPlan(syncScope);
  const filters: TrackerFilter[] = plan.filters;

  const filterResults = await (async () => {
    try {
      // Sequential, not Promise.all: firing every filter's pages at once is what
      // tripped BFMR's 429 rate limit.
      const out: Awaited<ReturnType<typeof getMyTrackerAll>>[] = [];
      for (const f of filters) out.push(await getMyTrackerAll(creds, f));
      return out;
    } catch (e) {
      return Response.json({ error: `BFMR fetch failed: ${e}` }, { status: 502 });
    }
  })();
  if (filterResults instanceof Response) return filterResults;
  const allItems = new Map<string, Record<string, unknown>>();
  // Dedup is FIRST-WINS on reserve_id, which is correct only if BFMR never
  // returns two distinct line items under one reserve_id. That assumption has
  // never been verified, and the local schema bakes it in a second time via
  // @@unique([userId, reserveId]) -- so if it is wrong, a colliding line is
  // dropped here and would be overwritten by the upsert even if it survived.
  //
  // Rather than guess, count the collisions and report them. If
  // reserveIdCollisions comes back 0 after a full paginated sync, the
  // assumption holds and pagination was the whole bug. If it comes back
  // non-zero, the unique key is wrong and needs a migration to include a
  // per-line discriminator (my_tracker_id). Do not change the schema on
  // suspicion -- make the sync say which it is.
  let rawItemCount = 0;
  let reserveIdCollisions = 0;
  const collisionSamples: string[] = [];
  for (const items of filterResults) {
    for (const item of items) {
      rawItemCount++;
      const key = reservationLineKey(item);
      if (!item.reserve_id && !item.purchase_id && !item.shipment_id) continue;
      const existing = allItems.get(key);
      if (!existing) {
        allItems.set(key, item as Record<string, unknown>);
        continue;
      }
      // Same key seen again. Identical row re-fetched under another filter is
      // expected and harmless; a genuinely DIFFERENT line item is the bug.
      const sameLine =
        String(existing.my_tracker_id ?? '') === String((item as Record<string, unknown>).my_tracker_id ?? '') &&
        String(existing.qty ?? '') === String((item as Record<string, unknown>).qty ?? '');
      if (!sameLine) {
        reserveIdCollisions++;
        if (collisionSamples.length < 10) {
          collisionSamples.push(
            `${key}: kept qty=${existing.qty} tracker=${existing.my_tracker_id} / dropped qty=${(item as Record<string, unknown>).qty} tracker=${(item as Record<string, unknown>).my_tracker_id}`,
          );
        }
      }
    }
  }

  // Open-status pull: a local open reservation that did not come back has moved to a
  // finished status (paid, cancelled, ...). Look each up by its retailer order number
  // (capped, sequential) rather than pulling every finished status each sync. Hits are
  // filtered to that exact order, so an ignored `search` can never inject other rows.
  let vanishedLookups = 0;
  let vanishedHits = 0;
  if (syncScope === 'open') {
    const localOpen = await prisma.bfmrReservation.findMany({
      where: { userId: uid, status: { notIn: ['paid', 'cancelled', 'returned', 'return', 'set_aside', 'closed'] } },
      select: { lineKey: true, bfmrOrderId: true, status: true },
    });
    for (const orderId of vanishedOrderIds(localOpen, new Set(allItems.keys()))) {
      vanishedLookups++;
      try {
        const hits = await getMyTracker(creds, vanishedLookupFilter(orderId));
        for (const item of itemsForOrder(hits as Record<string, unknown>[], orderId)) {
          if (!item.reserve_id && !item.purchase_id && !item.shipment_id) continue;
          const key = reservationLineKey(item);
          if (!allItems.has(key)) { allItems.set(key, item); vanishedHits++; }
        }
      } catch (e) {
        console.warn(`[bfmr-sync] vanished lookup for order ${orderId} failed:`, String(e).slice(0, 160));
      }
    }
  }

  // Build the upserts first, then flush in chunked batch transactions: one
  // round-trip per chunk instead of one per row (759 rows live). A failed
  // chunk rolls back only that chunk and throws -- same failure surface as
  // the old per-row await.
  const upsertOps = [];
  // Adopt rows whose purchase_id or shipment_id was just assigned (lineKey
  // changed) instead of inserting a twin; see lib/bfmrLineKeyAdopt.ts. The
  // purchase case needs every open line, so not on the narrow 'pending' pull.
  const fullPull = isFullPullScope(syncScope);
  const itemKeys = new Set(allItems.keys());
  let staleTwinIds: number[] = [];
  const reserveIdsSeen = [...allItems.values()].map((i) => (i.reserve_id ? String(i.reserve_id) : '')).filter(Boolean);
  if (reserveIdsSeen.length > 0) {
    const existingRows = await prisma.bfmrReservation.findMany({
      where: { userId: uid, reserveId: { in: reserveIdsSeen } },
      select: { id: true, lineKey: true, reserveId: true, purchaseId: true, shipmentId: true, status: true, _count: { select: { orderLinks: true, submittedShipments: true } } },
    });
    const adoptions = planLineKeyAdoptions([...allItems.values()], existingRows, { itemKeys, adoptUnpurchased: fullPull });
    for (const a of adoptions) {
      upsertOps.push(prisma.bfmrReservation.update({ where: { id: a.id }, data: { lineKey: a.toLineKey } }));
    }
    if (fullPull) {
      const adopted = new Set(adoptions.map((a) => a.id));
      staleTwinIds = staleReservedRowIds(
        existingRows
          .filter((r) => !adopted.has(r.id))
          .map((r) => ({ ...r, links: r._count.orderLinks + r._count.submittedShipments })),
        itemKeys,
      );
    }
  }
  for (const item of allItems.values()) {
    const reserveId = item.reserve_id ? String(item.reserve_id) : null;
    const lineKey = reservationLineKey(item);
    if (!item.reserve_id && !item.purchase_id && !item.shipment_id) continue;

    const datePaidRaw = item.date_paid ? new Date(String(item.date_paid)) : null;
    const datePaid = datePaidRaw && !isNaN(datePaidRaw.getTime()) ? datePaidRaw : null;

    const internalKey = item.key ? String(item.key) : null;
    upsertOps.push(prisma.bfmrReservation.upsert({
      where: { userId_lineKey: { userId: uid, lineKey } },
      create: {
        userId: uid,
        reserveId,
        lineKey,
        internalKey,
        purchaseId: item.purchase_id ? String(item.purchase_id) : null,
        shipmentId: item.shipment_id ? String(item.shipment_id) : null,
        bfmrOrderId: item.order_id ? String(item.order_id) : null,
        trackingNumber: item.tracking_number ? String(item.tracking_number) : null,
        dealTitle: item.deal_title ? String(item.deal_title) : null,
        itemName: item.item_name ? String(item.item_name) : null,
        status: deriveBfmrStatus(item),
        qty: parseInt(String(item.qty ?? '1')) || 1,
        retailPrice: parseMoney(item.retail_price),
        totalPayout: parseMoney(item.total_payout),
        datePaid,
        raw: JSON.stringify(item),
        lastSyncedAt: new Date(),
        // Fields needed at tracking-submission time. itemId/dealId are
        // opaque encoded strings on BFMR's side, not integers.
        myTrackerId: item.my_tracker_id ? Number(item.my_tracker_id) : null,
        itemId: item.item_id ? String(item.item_id) : null,
        dealId: item.deal_id ? String(item.deal_id) : null,
      },
      update: {
        lineKey,
        internalKey,
        purchaseId: item.purchase_id ? String(item.purchase_id) : null,
        shipmentId: item.shipment_id ? String(item.shipment_id) : null,
        bfmrOrderId: item.order_id ? String(item.order_id) : null,
        trackingNumber: item.tracking_number ? String(item.tracking_number) : null,
        dealTitle: item.deal_title ? String(item.deal_title) : null,
        itemName: item.item_name ? String(item.item_name) : null,
        status: deriveBfmrStatus(item),
        qty: parseInt(String(item.qty ?? '1')) || 1,
        retailPrice: parseMoney(item.retail_price),
        totalPayout: parseMoney(item.total_payout),
        datePaid,
        raw: JSON.stringify(item),
        lastSyncedAt: new Date(),
        ...(item.my_tracker_id ? { myTrackerId: Number(item.my_tracker_id) } : {}),
        itemId: item.item_id ? String(item.item_id) : null,
        dealId: item.deal_id ? String(item.deal_id) : null,
      },
    }));
  }

  let synced = 0;
  const UPSERT_CHUNK = 100;
  for (let i = 0; i < upsertOps.length; i += UPSERT_CHUNK) {
    await prisma.$transaction(upsertOps.slice(i, i + UPSERT_CHUNK));
    synced += Math.min(UPSERT_CHUNK, upsertOps.length - i);
  }

  // Unpurchased twins left behind before purchase adoption existed. Re-checked
  // for links at delete time so a link made during the sync is never lost.
  let staleTwinsRemoved = 0;
  if (staleTwinIds.length > 0) {
    const r = await prisma.bfmrReservation.deleteMany({
      where: { id: { in: staleTwinIds }, userId: uid, status: 'reserved', purchaseId: null, shipmentId: null, orderLinks: { none: {} }, submittedShipments: { none: {} } },
    });
    staleTwinsRemoved = r.count;
    if (r.count) console.log(`[bfmr-sync] removed ${r.count} unpurchased twin reservation row(s)`);
  }

  // Fallback: backfill myTrackerId from BFMR's Web App surface for
  // reservations the REST surface's status-enum sync still leaves null.
  // Confirmed live 2026-08-23 (order 880's Space Gray reservation): a
  // reservation with real BFMR data (my_tracker_id 4869593, status
  // "purchased") never appeared with a tracker id on the REST surface
  // despite a full 703-reservation sync -- genuinely two different BFMR
  // backends, not a REST query bug.
  //
  // Matching key: reserved_at + item model/name + qty + order_id. See
  // lib/bfmrJoin.ts bfmrJoinKey for the measured side-by-side that
  // establishes it, and for why each component is load-bearing.
  //
  // The previous key was `order_id|item_id|qty`, which could NEVER match:
  // item_id is opaque base64 on the REST surface and an integer on the Web
  // surface. Measured live 2026-08-25 it produced webBackfilled: 0 against
  // webNeeded: 681.
  //
  // Two other things were wrong with the old query and both are fixed here:
  //   - `bfmrOrderId: { not: null }` excluded exactly the rows this exists
  //     for. A reservation awaiting its FIRST order number has no
  //     bfmrOrderId, needs myTrackerId to get one pushed, and could
  //     therefore never be backfilled: you needed the order number to get
  //     the tracker id, and the tracker id to set the order number.
  //   - `itemId: { not: null }` is irrelevant now that itemId isn't in the
  //     key; the item identity comes from raw's item_model_number/item_name.
  //
  // Backfill ONLY when exactly one Web App row matches. Zero or more than
  // one match, and myTrackerId stays null -- "loudly wrong, not silently
  // wrong", same rule as the original my_tracker_id submit-time fix.
  // Retry window for the web backfill. Rows that were attempted and did not
  // match (ambiguous or unmatched) stay myTrackerId null BY DESIGN -- "loudly
  // wrong, not silently wrong" -- so `myTrackerId IS NULL` alone kept them in
  // this set forever: measured live 2026-09-09, webNeeded was 759 with only
  // 426 key-matching a Web App row and the other ~333 permanently unmatchable.
  // The set never emptied, so the headless-browser login + full tracker scrape
  // (~90s of this route's ~93-99s total) re-ran on EVERY sync -- including the
  // non-blocking auto-sync fired when an unlinked order page opens. It never
  // converged. A row is now eligible only if it was never attempted, or last
  // attempted more than this window ago; steady state has an empty set and no
  // scrape (the fast REST path below stays unconditional).
  const WEB_BACKFILL_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
  const retryCutoff = new Date(Date.now() - WEB_BACKFILL_RETRY_WINDOW_MS);
  // Escape hatch: an operator can force a re-attempt of ALL still-null rows
  // on demand (e.g. right after fixing the bug that caused the miss) instead
  // of waiting out the retry/date-cutoff rules below. Only this query's
  // where-clause is affected -- every other trigger keeps the classification.
  const forceWebBackfill = body?.trigger === 'force-web-backfill';
  // Date-cutoff rule (replaces the pure 24h throttle for non-forced triggers):
  // reserved on/after this date -> ALWAYS eligible every sync (recent misses
  // are usually a fixable bug, not permanent unmatchability); before it ->
  // permanently excluded (measured 2026-09-09: 333 of 759 still-unlinked rows
  // are permanently unmatchable -- mostly outside BFMR's own tracker history
  // window -- and retrying them forever is the regression the 24h window was
  // built to stop); reserved date missing/unparseable -> fall back to the
  // original 24h window.
  const WEB_BACKFILL_ALWAYS_RETRY_SINCE = '2026-09-01';
  const [allUnlinked, nullTrackerTotal] = await Promise.all([
    prisma.bfmrReservation.findMany({
      where: { userId: uid, myTrackerId: null },
      select: { id: true, bfmrOrderId: true, itemName: true, qty: true, raw: true, webBackfillAttemptedAt: true },
    }),
    prisma.bfmrReservation.count({ where: { userId: uid, myTrackerId: null } }),
  ]);
  // reserved_at is NOT a Prisma column -- it lives only inside the row's raw
  // JSON text (same extraction as normalizeBackfillLocal in lib/bfmrJoin.ts),
  // so the three-way classification happens here in application code, not in
  // the where-clause.
  const needsWebBackfill = forceWebBackfill ? allUnlinked : allUnlinked.filter(row => {
    let reservedAt: unknown;
    try {
      reservedAt = JSON.parse(row.raw ?? '{}').reserved_at;
    } catch {
      reservedAt = undefined;
    }
    // normalizeBfmrTimestamp only returns this exact shape when it actually
    // recognized the input as a date (its ISO/US-format branches); anything
    // it couldn't parse comes back as '' (missing input) OR the raw string
    // UNCHANGED (garbage input) -- it does NOT signal "unparseable" with ''
    // alone. Gate on the shape, not on '', or a garbage reserved_at value
    // that happens to sort lexically >= the cutoff string gets misread as a
    // valid recent date and wrongly marked always-eligible.
    const normalized = normalizeBfmrTimestamp(reservedAt);
    const isParsedDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(normalized);
    if (!isParsedDate) return row.webBackfillAttemptedAt == null || row.webBackfillAttemptedAt < retryCutoff;
    return normalized >= WEB_BACKFILL_ALWAYS_RETRY_SINCE;
  });
  // Still-unlinked rows already attempted within the retry window -- i.e. the
  // scrape was skipped for them this pass. Non-zero in steady state; zero on
  // the first post-deploy sync (which attempts everything and stamps the tail).
  const webBackfillSkipped = Math.max(0, nullTrackerTotal - needsWebBackfill.length);

  let webBackfilled = 0;
  let webAmbiguous = 0;
  let webUnmatched = 0;
  // Diagnostics for the backfill itself. webBackfilled: 0 was previously
  // indistinguishable between "the Web surface returned rows but none of the
  // keys matched" and "the Web fetch failed and we swallowed it" -- the catch
  // below only console.warn'd, so a broken login looked exactly like a clean
  // no-op. Both were live possibilities on 2026-08-25 with myTrackerId null
  // on 708/708 reservations, and neither could be told apart from the outside.
  let webRowCount: number | null = null;
  let webError: string | null = null;
  const webKeySamples: string[] = [];
  const localKeySamples: string[] = [];
  const restWrites = isRestWrites((await getSetting(uid, 'bfmr_write_transport'))?.value);
  const webSkippedRest = plan.runWebBackfill && needsWebBackfill.length > 0 && !sidecarWebRows && restWrites;
  if (shouldRunWebBackfill({
    planRuns: plan.runWebBackfill, needed: needsWebBackfill.length, restWrites, hasSidecarRows: !!sidecarWebRows,
  })) {
    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(uid, 'bfmr_email'),
      getSetting(uid, 'bfmr_password'),
    ]);
    if (sidecarWebRows || (emailSetting?.value && passwordSetting?.value)) {
      try {
        // Widest view BFMR serves, not the action_needed slice: that tab
        // returns 2 rows where 'all' over the same window returns 453, and
        // a reservation only needs its tracker id backfilled once.
        const webRows = sidecarWebRows ?? await getWebTrackerRows(
          emailSetting!.value, passwordSetting!.value, uid, WEB_BACKFILL_FETCH,
        );
        webRowCount = webRows.length;
        // The whole classification is a pure decision in lib/bfmrJoin.ts: the
        // 1:1 pass first, then matchSplitGroups on the leftovers only. This
        // route just executes the write plan it returns -- matched updates and
        // every id that must be stamped (matched, ambiguous AND unmatched alike,
        // so they drop out of the retry set until the window above elapses).
        const normalizedLocals = needsWebBackfill.map(normalizeBackfillLocal);
        const now = new Date();
        const { matchedUpdates, stampIds, counts, samples } = resolveTrackerBackfill(normalizedLocals, webRows);
        // Key samples come from the resolver: they are the keys the join
        // ACTUALLY used -- the only signal separating "the Web surface returned
        // rows but none matched" from "the login broke and we swallowed it".
        webKeySamples.push(...samples.web);
        localKeySamples.push(...samples.local);
        webBackfilled = counts.backfilled;
        webAmbiguous = counts.ambiguous;
        webUnmatched = counts.unmatched;
        // Chunked batch transactions: one round-trip per chunk instead of one
        // per row. A failed chunk rolls back only that chunk and throws, same
        // as the old per-row await -- a Web-surface outage still must not fail
        // the REST sync (the catch below handles it).
        const UPDATE_CHUNK = 100;
        for (let i = 0; i < matchedUpdates.length; i += UPDATE_CHUNK) {
          await prisma.$transaction(
            matchedUpdates.slice(i, i + UPDATE_CHUNK).map(u =>
              prisma.bfmrReservation.update({
                where: { id: u.id },
                data: { myTrackerId: u.myTrackerId, webBackfillAttemptedAt: now },
              }),
            ),
          );
        }
        for (let i = 0; i < stampIds.length; i += UPDATE_CHUNK) {
          await prisma.$transaction(
            stampIds.slice(i, i + UPDATE_CHUNK).map(id =>
              prisma.bfmrReservation.update({
                where: { id },
                data: { webBackfillAttemptedAt: now },
              }),
            ),
          );
        }
      } catch (e) {
        // Still non-fatal -- a Web-surface outage must not fail the whole
        // REST sync -- but it is no longer invisible. Silently swallowing
        // this is what made a broken backfill look like a working one.
        webError = String(e);
        console.warn(`[bfmr/sync-reservations] web-surface backfill failed, skipping: ${e}`);
      }
    }
  }

  // Auto-link freshly-synced reservations to local orders (by BFMR order id
  // or tracking number) and refresh sale prices on anything that got a link.
  const autoLinked = await autoLinkBfmrReservations(uid);

  // A 'reserved' row BFMR no longer returns by a FULL pull is a ghost, but the pull alone
  // proves little: the 'open' scope leaves out cancelled / set_aside rows and the per-order
  // lookup only covers rows with an order number. So a ghost is first looked up among the
  // terminal statuses (BFMR says cancelled / set_aside: that status, "Cancelled on BFMR"),
  // and only marked not_reserved when it is also missing from BFMR's active reservations.
  // Any lookup failure marks nothing. If BFMR returns the line later the next upsert restores
  // its real status. Nothing is deleted. Runs AFTER autoLink so a row that just gained a link
  // is judged with it.
  let notReserved = 0;
  if (fullPull) {
    const reservedLocal = await prisma.bfmrReservation.findMany({
      where: { userId: uid, status: 'reserved', purchaseId: null, shipmentId: null },
      select: { id: true, lineKey: true, reserveId: true, status: true, purchaseId: true, shipmentId: true },
    });
    const ghostIds = new Set(ghostReservedRowIds(reservedLocal, itemKeys));
    const ghosts = reservedLocal.filter((r) => ghostIds.has(r.id));
    if (ghosts.length > 0) {
      try {
        const terminalByReserveId = new Map<string, string>();
        if (syncScope === 'open') {
          const terminal = await getMyTrackerAll(creds, { status: 'cancelled,set_aside', page_size: 200 });
          for (const it of terminal) {
            const rid = it.reserve_id ? String(it.reserve_id) : '';
            if (rid) terminalByReserveId.set(rid, deriveBfmrStatus(it as Record<string, unknown>));
          }
        }
        // null (list missing / unreadable) means unknown: planGhostResolution then marks nothing.
        const activeList = await getActiveReservations(creds);
        const active = activeList === null ? null : activeReserveIds(activeList);
        const plan = planGhostResolution(ghosts, terminalByReserveId, active);
        for (const t of plan.terminal) {
          await prisma.bfmrReservation.updateMany({ where: { id: t.id, userId: uid, status: 'reserved' }, data: { status: t.status } });
        }
        if (plan.notReserved.length > 0) {
          const r = await prisma.bfmrReservation.updateMany({
            where: { id: { in: plan.notReserved }, userId: uid, status: 'reserved' },
            data: { status: NOT_RESERVED_STATUS },
          });
          notReserved = r.count;
          console.warn(`[bfmr-sync] ${r.count} reserved row(s) are no longer on BFMR; marked ${NOT_RESERVED_STATUS}`);
        }
      } catch (e) {
        console.warn('[bfmr-sync] ghost check failed, nothing marked not_reserved:', String(e).slice(0, 160));
      }
    }
  }

  // This sync is the moment reservation payouts change, so it's also the
  // moment link value snapshots go stale. OrderBfmrLink.value is captured at
  // link time and never re-synced, and recalcBfmrSalePrice sums those
  // snapshots — a revised reservation therefore moves an order's payout with
  // nothing to show for it (order 880: a link holding 1460 against a
  // reservation worth 2190, $730 short). Report the drift here rather than
  // rewriting it: value is user-editable, so a re-derive would overwrite
  // hand-entered corrections. The linker offers a per-link "use BFMR's
  // number" button for the ones that really are stale.
  const staleLinks = await findStaleBfmrLinkValues(uid);
  for (const s of staleLinks) {
    console.warn(
      `[bfmr/sync-reservations] stale link value: link ${s.linkId} (order ${s.orderId}, reservation ${s.reservationId}) value ${s.actual} vs current share ${s.expected} for ${s.linkQuantity}/${s.reservationQty} units (delta ${s.delta})`,
    );
  }

  // Stale-link reconciliation: a reservation that went bare (purchaseId and
  // shipmentId nulled) while still holding OrderBfmrLinks keeps pointing at
  // the stale row forever, and its live sibling stays unlinked. The resolver
  // in lib/bfmrJoin.ts emits a migration only when exactly one bare-linked
  // row and exactly one qty-matching live-unlinked sibling share a reserveId;
  // anything ambiguous resolves to nothing -- never guess. We move the links
  // onto the live sibling but leave the stale bare row itself untouched.
  const [bareLinkedRows, liveUnlinkedRows] = await Promise.all([
    prisma.bfmrReservation.findMany({
      where: { userId: uid, purchaseId: null, shipmentId: null, orderLinks: { some: {} } },
      select: { id: true, reserveId: true, qty: true },
    }),
    prisma.bfmrReservation.findMany({
      where: { userId: uid, OR: [{ purchaseId: { not: null } }, { shipmentId: { not: null } }], orderLinks: { none: {} } },
      select: { id: true, reserveId: true, qty: true },
    }),
  ]);
  const staleLinkMigrations = resolveStaleReservationLinkMigrations(bareLinkedRows, liveUnlinkedRows);
  for (const m of staleLinkMigrations) {
    await prisma.orderBfmrLink.updateMany({ where: { reservationId: m.fromId }, data: { reservationId: m.toId } });
  }

  // Store BFMR's payment days (and backfill existing paid reservations) so a deposit links to exactly that day's orders.
  // Non-fatal: the deposit matcher still derives the same batches itself.
  let paymentGroups: { exact: number; totalOnly: number } | null = null;
  try { paymentGroups = await recordBfmrPaymentGroups(uid); } catch (e) { console.warn(`[bfmr-sync] payment groups failed: ${e}`); }

  // fetched/unique are the diagnostic pair. Before pagination they were
  // capped at 5 x page_size; a fetched count above that is proof the tail was
  // previously being dropped. reserveIdCollisions answers the open question
  // about whether @@unique([userId, reserveId]) is a valid assumption --
  // non-zero means it is not, and the schema needs a per-line discriminator.
  return Response.json({
    synced,
    autoLinked,
    fetched: rawItemCount,
    scope: syncScope,
    vanishedLookups,
    vanishedHits,
    unique: allItems.size,
    reserveIdCollisions,
    webBackfilled,
    // Rows where more than one Web App row shares the join key. Deliberately
    // left null rather than guessed -- see the join comment in lib/bfmrJoin.ts.
    webAmbiguous,
    // Rows with no Web App counterpart at all: mostly reservations older than
    // the 12-month window BFMR will serve. Non-zero is normal.
    webUnmatched,
    // webNeeded/webRows/webError separate the three ways backfill can produce
    // zero: nothing needed it, the Web surface gave us nothing, or it gave us
    // rows whose keys don't line up with ours. The key samples show which --
    // they are ids, not secrets.
    // Rows eligible for backfill this pass (never attempted, or last attempt
    // older than the retry window) -- i.e. whether the scrape actually ran.
    webNeeded: needsWebBackfill.length,
    // Still-unlinked rows already attempted within the retry window; the
    // scrape was skipped for them. Non-zero in steady state (this is what
    // makes subsequent syncs fast); zero on the first post-deploy sync.
    webBackfillSkipped,
    // True when REST writes are on and the website login was skipped on purpose.
    webSkippedRest,
    webRows: webRowCount,
    ...(sidecarWebRows ? { webRowsAccepted: sidecarWebRows.length } : {}),
    ...(webError ? { webError } : {}),
    ...(webKeySamples.length ? { webKeySamples } : {}),
    ...(localKeySamples.length ? { localKeySamples } : {}),
    ...(collisionSamples.length ? { collisionSamples } : {}),
    // Non-zero means at least one order's payout is derived from a value
    // BFMR no longer agrees with. Samples are capped so the response stays
    // small on a large drift.
    paymentGroups,
    staleLinkValues: staleLinks.length,
    ...(staleLinks.length ? { staleLinkValueSamples: staleLinks.slice(0, 10) } : {}),
    // Links moved off a stale bare row onto its live sibling this pass.
    // Non-zero means the duplicate-on-purchase bug actually fired and was
    // reconciled; samples are capped so the response stays small.
    staleLinkMigrations: staleLinkMigrations.length,
    ...(staleLinkMigrations.length ? { staleLinkMigrationSamples: staleLinkMigrations.slice(0, 10) } : {}),
    // Unpurchased twin rows deleted (see lib/bfmrLineKeyAdopt.ts staleReservedRowIds).
    staleTwinsRemoved,
    // Local 'reserved' rows BFMR no longer holds, marked not_reserved this pass.
    notReserved,
  });
}
