import { prisma, getSetting } from '@/lib/db';
import { getBgAccessToken } from '@/lib/bgAuth';
import { getCommitments, getDeals } from '@/lib/buyinggroup';
import { checkSyncGuard } from '@/lib/bgSyncGuard';
import { sameTerms, unitPrice, parseCommitmentTerms, commitmentFulfilledAt, type PriceTerms } from '@/lib/bgPriceChange';
import { repriceCommitmentOrders, notifyPriceChange, worthTelling } from '@/lib/commitmentReprice';
import { bgPayoutTiers, tierShortText, TIER_GRACE_MS } from '@/lib/bgPayoutTiers';
import { underpaidByDelivery, paymentCheck, disputeText, PAYMENT_WATCH_DAYS, type PaymentCheck } from '@/lib/bgPriorityWatch';
import { loadDeliveredAt, commitmentCarrierDelivery } from '@/lib/bgCommitmentDelivery';
import { withDealStores, storedDealItem } from '@/lib/bgDealLinks';
import { trackingFromRecord } from '@/lib/bgTrackingDue';
import { sendPushover } from '@/lib/pushover';

// Sync the user's BuyingGroup commitments into our DB. Upserts by
// (userId, commitmentId). Shared by the sync route and the import's pre-match refresh.
export async function syncBgCommitments(uid: number): Promise<Response> {
    let token: string;
  try {
    token = await getBgAccessToken(uid);
  } catch (e) {
    return Response.json({ error: `BG auth failed: ${String(e)}` }, { status: 401 });
  }

  // Paginate through all commitments. BG's get_commitments takes page +
  // page_size; loop until we've fetched everything reported in count.
  const commitments: Awaited<ReturnType<typeof getCommitments>>['commitments'] = [];
  try {
    // count is null when BG's response carries no total (current paginated
    // format): page until an empty page or one that adds no new commitment
    // (guards against BG ignoring `page` and returning page 1 forever).
    const seen = new Set<string>();
    let page = 1;
    while (true) {
      const { commitments: batch, count } = await getCommitments(token, page, 100);
      const fresh = batch.filter(c => !seen.has(c.commitment_id));
      for (const c of fresh) seen.add(c.commitment_id);
      commitments.push(...fresh);
      if (batch.length === 0 || fresh.length === 0) break;
      if (count != null && commitments.length >= count) break;
      page++;
      if (page > 50) break; // safety cap — 5000 commitments shouldn't be possible
    }
  } catch (e) {
    return Response.json({ error: `BG fetch failed: ${String(e)}` }, { status: 502 });
  }

  // Pull the current state of every commitment for this user so we can log
  // count/fulfilled diffs per row. Without this it's impossible to tell from
  // docker logs whether BG is returning stale data or our upsert is wrong.
  const existing = await prisma.buyingGroupCommitment.findMany({
    where: { userId: uid },
    select: { id: true, commitmentId: true, raw: true, count: true, fulfilled: true, status: true, price: true, commission: true, pendingPrice: true, pendingCommission: true, fulfilledAt: true },
  });
  const guard = checkSyncGuard(commitments.length, existing.length);
  if (guard) return guard;
  const existingByCmId = new Map(existing.map(e => [e.commitmentId, e]));
  const seenCmIds = new Set<string>();

  // Store links live on the deal, not the commitment. One paged pass over BG's deal list, only when an open
  // commitment has no saved links yet; stops once every wanted deal is found. Failure just leaves links as they are.
  const wanted = new Set(commitments.filter(c => (c.status === 'ACTIVE' || c.status === 'PARTIALLY FULFILLED') && c.fulfilled < c.count && storedDealItem(existingByCmId.get(c.commitment_id)?.raw).length === 0).map(c => c.deal_id));
  const dealsById = new Map<string, { deal_item?: unknown }>();
  try {
    for (let page = 1; page <= 20 && wanted.size > 0; page++) {
      const { results, count } = await getDeals(token, { page, pageSize: 60, dataType: 'active' });
      for (const d of results) { dealsById.set(d.deal_id, d); wanted.delete(d.deal_id); }
      // BG may cap the page below pageSize, so judge the last page by what came back (as lib/crossGroupIndex.ts does).
      if (results.length === 0 || page * results.length >= count) break;
    }
  } catch (e) {
    console.error('[bg/sync-commitments] deal links fetch failed:', String(e).slice(0, 160));
  }

  let upserted = 0;
  let changed = 0;
  const syncedAt = new Date();
  // BuyingGroup moved a commitment's price or commission: its linked orders'
  // sale prices are re-figured once every row is written.
  const priceChanges: { id: number; commitmentId: string; from: PriceTerms; to: PriceTerms }[] = [];
  for (const c of commitments) {
    // Parse "MM-DD-YYYY" → Date. BG uses US-style format.
    const expiryDay = parseUsDate(c.expiry_day);
    const createdDt = parseUsDateTime(c.created_dt);
    const total = parseFloat(c.total) || 0;

    seenCmIds.add(c.commitment_id);
    const prev = existingByCmId.get(c.commitment_id);
    // A price or commission that is missing or not a number is not a price change: keep the previous terms
    // (a new row has none, so it stores 0).
    const parsed = parseCommitmentTerms(c.price, c.commission);
    const price = parsed?.price ?? prev?.price ?? 0;
    const commission = parsed?.commission ?? prev?.commission ?? 0;
    // When this sync first sees every unit in: the date a tiered payout is judged by. A commitment first
    // seen already fulfilled gets no date (when it filled is unknown).
    const fulfilledAt = commitmentFulfilledAt(prev, c, syncedAt);
    const tracking = trackingFromRecord(c);
    const trackingDue = { trackingDueAt: tracking.dueAt, trackingLinkState: tracking.state };
    if (prev) {
      const countDiff = prev.count !== c.count;
      const fulDiff = prev.fulfilled !== c.fulfilled;
      const statusDiff = prev.status !== (c.status ?? 'UNKNOWN');
      const from = { price: prev.price, commission: prev.commission };
      const to = { price, commission };
      const priceDiff = parsed != null && !sameTerms(from, to);
      if (priceDiff) priceChanges.push({ id: prev.id, commitmentId: c.commitment_id, from, to });
      if (countDiff || fulDiff || statusDiff || priceDiff) {
        changed++;
        console.log(
          `[bg/sync-commitments] ${c.commitment_id} changed:` +
          (countDiff ? ` count ${prev.count}→${c.count}` : '') +
          (fulDiff ? ` fulfilled ${prev.fulfilled}→${c.fulfilled}` : '') +
          (statusDiff ? ` status ${prev.status}→${c.status ?? 'UNKNOWN'}` : '') +
          (priceDiff ? ` unit ${unitPrice(from).toFixed(2)}→${unitPrice(to).toFixed(2)}` : '')
        );
      }
    } else {
      console.log(`[bg/sync-commitments] ${c.commitment_id} NEW count=${c.count} status=${c.status ?? 'UNKNOWN'}`);
    }

    await prisma.buyingGroupCommitment.upsert({
      where: { userId_commitmentId: { userId: uid, commitmentId: c.commitment_id } },
      create: {
        userId: uid,
        commitmentId: c.commitment_id,
        dealId: c.deal_id,
        dealTitle: c.deal?.title ?? '',
        itemId: c.item?.item_id ?? null,
        itemImage: c.item?.image_new ?? null,
        count: c.count,
        fulfilled: c.fulfilled,
        expiryDay,
        price,
        commission,
        total,
        bgPointsReward: c.bg_points_reward ?? 0,
        status: c.status ?? 'UNKNOWN',
        createdDt,
        raw: JSON.stringify(withDealStores(c, dealsById.get(c.deal_id), prev?.raw)),
        ...trackingDue,
      },
      update: {
        dealTitle: c.deal?.title ?? '',
        itemId: c.item?.item_id ?? null,
        itemImage: c.item?.image_new ?? null,
        count: c.count,
        fulfilled: c.fulfilled,
        expiryDay,
        price,
        commission,
        total,
        bgPointsReward: c.bg_points_reward ?? 0,
        status: c.status ?? 'UNKNOWN',
        raw: JSON.stringify(withDealStores(c, dealsById.get(c.deal_id), prev?.raw)),
        ...trackingDue,
        fulfilledAt,
        lastSyncedAt: new Date(),
        // The price change an email said was coming is here.
        ...(parsed != null && prev?.pendingPrice != null && sameTerms({ price, commission }, { price: prev.pendingPrice, commission: prev.pendingCommission ?? commission })
          ? { pendingPrice: null, pendingCommission: null, pendingAt: null }
          : {}),
      },
    });
    upserted++;
  }

  // Catch the inverse: rows we had locally that BG didn't return this sync.
  // That's the most likely cause of "I edited the count but it didn't update"
  // — BG silently stops returning the commitment (status filter? expiry?).
  const missing = existing.filter(e => !seenCmIds.has(e.commitmentId));
  if (missing.length > 0) {
    console.log(`[bg/sync-commitments] ${missing.length} commitment(s) MISSING from BG response`);
    if (process.env.LOG_LEVEL === 'debug') {
      for (const m of missing) {
        console.debug(`[bg/sync-commitments] ${m.commitmentId} MISSING from BG response (was count=${m.count}, status=${m.status})`);
      }
    }
  }

  const day = new Date().toISOString().slice(0, 10);
  for (const ch of priceChanges) {
    try {
      const results = await repriceCommitmentOrders(ch.id, ch.commitmentId, ch.to, day);
      if (worthTelling(results)) await notifyPriceChange(uid, ch.commitmentId, ch.from, ch.to, '', results, false);
    } catch (e) {
      console.error(`[bg/sync-commitments] ${ch.commitmentId} reprice failed:`, String(e).slice(0, 160));
    }
  }

  const tierShort = await checkTierPayouts(uid, syncedAt).catch(e => {
    console.error('[bg/sync-commitments] tier check failed:', String(e).slice(0, 160));
    return 0;
  });

  console.log(`[bg/sync-commitments] done: returned=${commitments.length} changed=${changed} missing=${missing.length} repriced=${priceChanges.length} tierShort=${tierShort}`);
  return Response.json({ synced: upserted, changed, missing: missing.length, repriced: priceChanges.length, tierShort });
}

// Tiered payouts (lib/bgPayoutTiers.ts, lib/bgPriorityWatch.ts), each told to the user once. The tier is judged on
// the carrier's delivery date when known, else on when BG marked the commitment fulfilled.
//  (a) BG marked it fulfilled 24 h ago and pays less than the tier the delivery earned.
//  (b) it was delivered inside a faster tier and the dispute date has passed with it unpaid or paid below the tier
//      (lib/bgPriorityWatch.ts paymentCheck). This runs over every commitment, past ones included, so old cases are
//      caught on the next sync; deliveries older than PAYMENT_WATCH_DAYS are marked without a push. Read-only against BG.
async function checkTierPayouts(uid: number, now: Date): Promise<number> {
  const rows = await prisma.buyingGroupCommitment.findMany({
    where: { userId: uid, OR: [{ tierShortAt: null }, { payoutLateAt: null }], orderLinks: { some: {} } },
    select: {
      id: true, commitmentId: true, dealTitle: true, commission: true, count: true, fulfilled: true, fulfilledAt: true, raw: true, tierShortAt: true, payoutLateAt: true,
      orderLinks: { select: { quantity: true, order: { select: { id: true, trackingNumbers: true, bgPaidAt: true } } } },
    },
  });
  const deliveredAt = await loadDeliveredAt(uid, rows);
  const graceEnd = now.getTime() - TIER_GRACE_MS;
  const short: { r: (typeof rows)[number]; earned: NonNullable<ReturnType<typeof underpaidByDelivery>>; carrier: Date | null }[] = [];
  const late: { r: (typeof rows)[number]; check: PaymentCheck }[] = [];
  for (const r of rows) {
    const tiers = bgPayoutTiers(r.raw);
    const carrier = commitmentCarrierDelivery(r, deliveredAt);
    if (!r.tierShortAt && r.fulfilledAt && r.fulfilledAt.getTime() <= graceEnd) {
      const earned = underpaidByDelivery(tiers, r.commission, carrier, r.fulfilledAt);
      if (earned) short.push({ r, earned, carrier });
    }
    if (!r.payoutLateAt) {
      const units = Math.min(r.orderLinks.reduce((n, x) => n + x.quantity, 0), r.count);
      const check = paymentCheck({ tiers, commission: r.commission, units, carrierDeliveredAt: carrier, fulfilledAt: r.fulfilledAt, links: r.orderLinks.map(x => ({ quantity: x.quantity, paidAt: x.order.bgPaidAt })), now });
      if (check?.disputeDue) late.push({ r, check });
    }
  }
  if (short.length === 0 && late.length === 0) return 0;
  const [key, token] = await Promise.all([getSetting(uid, 'pushover_user_key'), getSetting(uid, 'pushover_app_token')]);
  const push = (text: string, title: string) => key?.value && token?.value
    ? sendPushover(key.value, token.value, text, title).catch(e => console.error('[bg/sync-commitments] tier pushover failed:', String(e).slice(0, 160)))
    : Promise.resolve();
  for (const { r, earned, carrier } of short) {
    console.log(`[bg/sync-commitments] ${r.commitmentId} tier short: paid ${r.commission.toFixed(2)} earned ${earned.label} ${earned.commission.toFixed(2)}`);
    if (now.getTime() - r.fulfilledAt!.getTime() <= PAYMENT_WATCH_DAYS * 86_400_000) await push(tierShortText(r.dealTitle, r.commitmentId, r.commission, earned, r.fulfilled, r.fulfilledAt!, carrier), 'BuyingGroup paid the wrong tier');
    await prisma.buyingGroupCommitment.update({ where: { id: r.id }, data: { tierShortAt: now } });
  }
  for (const { r, check } of late) {
    console.log(`[bg/sync-commitments] ${r.commitmentId} dispute due: ${check.state}, ${check.tier.label} delivered ${check.deliveredAt.toISOString().slice(0, 10)}, owed ${check.owed.toFixed(2)}`);
    if (now.getTime() - check.deliveredAt.getTime() <= PAYMENT_WATCH_DAYS * 86_400_000) await push(disputeText(r.dealTitle, r.commitmentId, check), 'BuyingGroup payment: open a dispute');
    await prisma.buyingGroupCommitment.update({ where: { id: r.id }, data: { payoutLateAt: now } });
  }
  return short.length + late.length;
}

function parseUsDate(s: string | null | undefined): Date | null {
  if (!s) return null;
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  const [, mm, dd, yyyy] = m;
  return new Date(`${yyyy}-${mm}-${dd}T00:00:00Z`);
}

function parseUsDateTime(s: string | null | undefined): Date | null {
  if (!s) return null;
  // "06-22-2026, 08:50:27"
  const m = s.match(/^(\d{2})-(\d{2})-(\d{4}),?\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return parseUsDate(s);
  const [, mm, dd, yyyy, h, min, sec] = m;
  return new Date(`${yyyy}-${mm}-${dd}T${h}:${min}:${sec}Z`);
}
