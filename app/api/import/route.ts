import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting } from '@/lib/db';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { autoSubmitTrackingForOrders } from '@/lib/autoSubmitTracking';
import { isFedExNumber } from '@/lib/carrier';
import { autoLinkBfmrReservations } from '@/lib/bfmrAutoLink';
import { matchOrdersToCommitments } from '@/lib/commitmentMatchRun';
import { resyncCommitmentSources } from '@/lib/importResyncRun';
import { alertCouldNotLink } from '@/lib/fillFailureRun';
import { fillGroups } from '@/lib/groupFillRun';
import { captureDeliveryPhoto } from '@/lib/deliveryPhoto';
import { computeCashback } from '@/lib/cashback';
import { ratesOn, type CardWithRates } from '@/lib/cardRates';
import { resolveOrderSyncFields, parseUserEditedFields } from '@/lib/orderFieldSync';
import { isPlaceholderDescription, isReplaceableDescription } from '@/lib/gapFill';
import { cancelledOrderMoney } from '@/lib/orderNotes';
import { releaseCancelledOrder, type ReleasedLink } from '@/lib/orderCancel';
import { reduceAfterCancel } from '@/lib/cancelReduceRun';
import { NextRequest } from 'next/server';
import { serializeOrderImports } from '@/lib/orderCreateOnce';
import { matchShippingRule } from '@/lib/shippingRuleMatch';
import { cleanSubtotal, costcoReward, isCostco } from '@/lib/costcoReward';
import { rewardRate, syncMemberReward } from '@/lib/memberRewardSync';
import { recordImportSignals } from '@/lib/merchantDeliveryDb';
import { recordExpectedFromText } from '@/lib/expectedDeliveryDb';
import { deliveredNumbers } from '@/lib/merchantDelivery';
import { earlierTime } from '@/lib/orderedAt';
import { mergeEmailTracking } from '@/lib/trackingMerge';
import { pickByOrderNumber } from '@/lib/orderPick';

type ImportRow = {
  platform: string;
  orderNumber: string;
  orderDate: string;
  orderedAt?: string;           // the moment the order was placed (order-placed email's own time); only ever fills or moves earlier
  itemDescription: string;
  cost: number;
  shippingCost: number;
  salePrice: number | null;
  buyerId: string;
  cardId: string;
  cashbackAmount: number;
  sourceUrl?: string;
  shippingAddress?: string;
  trackingNumbers?: string[];
  paymentLast4?: string; // scraped from order's payment-method line — used to auto-assign card when matching exactly one saved card
  replaceCard?: boolean; // the order's card was changed on the shop's page after it was saved: replace a stored card that was not hand-edited (lib/amazonCompare.ts)
  paymentRatePercent?: number; // scraped total "Earns X% back[, extra Y%]" rate — disambiguates last4 matches against multiple saved cards for the same physical card at different bonus-rate tiers (e.g. Amazon Store Card base/No-Rush/Amazon Day)
  taxAmount?: number | null;      // sales tax shown by the source (null/absent = not shown); kept apart from `cost`
  subtotalAmount?: number | null; // pre-tax total (cost - tax) when taxAmount is known
  merchandiseSubtotal?: number | null; // Costco: merchandise less discounts, before tax and shipping (the Executive reward's base)
  noRushBonusPercent?: number; // Amazon No-Rush delivery bonus, e.g. 2 for "extra 2% on items using No-Rush delivery"
  deliveryPhotoUrl?: string; // signed URL to the carrier's proof-of-delivery image; downloaded server-side because the URL expires
  deliveryPhotoBase64?: string; // photo bytes already fetched by the extension (used when the URL needs the user's session cookies, e.g. Walmart)
  deliveryPhotoMime?: string;   // content-type for the bytes above
  cancelled?: boolean;          // when true: mark matching existing order as cancelled (no new creation)
  updateOnly?: boolean;         // when true: only fill an existing order (e.g. a shipping email), never create one
  deliveredText?: string;       // Amazon / Walmart page text around its "Delivered" line; the delivered date is read from it (lib/merchantDelivery.ts)
  expectedText?: string;        // Amazon / Walmart page text for a shipment not delivered yet ("Arriving Nov 30"); read relative to the import time (lib/expectedDelivery.ts)
  deliveredEmailAt?: string;    // date of a "delivered" email: the delivered date when the page gave none
  deliveredEmailNumbers?: string[]; // tracking numbers the delivered email(s) carried
  trackingShippedAt?: Record<string, string>; // tracking number -> date of the shipping email that carried it
};

function normalize(n: string | null | undefined): string {
  return (n ?? '').replace(/\D/g, '');
}

function isUselessDescription(desc: string | null | undefined): boolean {
  if (!desc) return true;
  const d = desc.trim().toLowerCase();
  return !d || d === 'walmart.com' || d === 'amazon.com' || d === 'costco.com';
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Extension-User-Id, X-Extension-Secret',
    },
  });
}

// One import at a time: each pass reads the existing orders and then creates
// the missing ones, so two overlapping passes would both insert the same order.
export function POST(req: NextRequest) {
  return serializeOrderImports(() => importOrders(req));
}

async function importOrders(req: NextRequest) {
  try {
  // Extension passes user id via header; fall back to session
  const sessionUid = await getSessionUserId();
  const userId = resolveExtensionUserId(req, sessionUid);
  const parsed = await req.json();
  const rawRows: ImportRow[] = Array.isArray(parsed) ? parsed.filter((r): r is ImportRow => r !== null && typeof r === 'object') : [];
  // Tax figures come from scrapers: keep only sane numbers, drop the rest (null = unknown, never a guess).
  for (const r of rawRows) {
    const okNum = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    if (!okNum(r.taxAmount)) { r.taxAmount = null; r.subtotalAmount = null; }
    else if (!okNum(r.subtotalAmount)) r.subtotalAmount = null;
    r.merchandiseSubtotal = cleanSubtotal(r.merchandiseSubtotal);
    // Delivery hints are free text from scrapers and mail: keep them short, drop anything that is not a string.
    r.deliveredText = typeof r.deliveredText === 'string' ? r.deliveredText.slice(0, 400) : undefined;
    r.expectedText = typeof r.expectedText === 'string' ? r.expectedText.slice(0, 600) : undefined;
    r.deliveredEmailAt = typeof r.deliveredEmailAt === 'string' ? r.deliveredEmailAt.slice(0, 40) : undefined;
    r.deliveredEmailNumbers = Array.isArray(r.deliveredEmailNumbers) ? r.deliveredEmailNumbers.filter(s => typeof s === 'string').slice(0, 20) : undefined;
    const shipped = r.trackingShippedAt;
    r.trackingShippedAt = shipped && typeof shipped === 'object' && !Array.isArray(shipped)
      ? Object.fromEntries(Object.entries(shipped).filter(([k, v]) => typeof v === 'string' && k.length <= 40).slice(0, 20))
      : undefined;
  }
  const costcoRate = await rewardRate(userId ?? null);
  console.log(`[import] received ${rawRows.length} rows, first:`, rawRows.length > 0 ? JSON.stringify(rawRows[0]).slice(0, 200) : '(empty payload)');

  // Filter out rows with unparseable dates
  const dateFiltered = rawRows.filter(r => {
    if (!r.orderDate) return false;
    const d = new Date(r.orderDate);
    return !isNaN(d.getTime());
  });

  // Load blocked addresses, shipping rules, skip list, and the pickup-ignore
  // platform list up front
  const [blockedPatterns, shippingRules, skipList, pickupIgnoreSetting] = await Promise.all([
    prisma.blockedAddress.findMany({ select: { pattern: true } }),
    prisma.shippingRule.findMany({ select: { pattern: true, buyerId: true } }),
    prisma.bfmrSkip.findMany({ select: { orderNumber: true } }),
    getSetting(userId ?? null, 'pickup_ignore_platforms'),
  ]);
  const skipSet = new Set(skipList.map(s => normalize(s.orderNumber)));
  const pickupIgnorePlatforms: string[] = (() => {
    try { return JSON.parse(pickupIgnoreSetting?.value ?? '[]'); } catch { return []; }
  })();

  function matchBuyerId(addr: string | undefined): number | null {
    if (!addr) return null;
    return matchShippingRule(addr, shippingRules)?.buyerId ?? null;
  }

  function matchedBlockedPattern(addr: string | undefined): string | null {
    if (!addr || blockedPatterns.length === 0) return null;
    const lower = addr.toLowerCase();
    const m = blockedPatterns.find(b => lower.includes(b.pattern.toLowerCase()));
    return m?.pattern ?? null;
  }

  // In-store pickup detection: opt-in per platform (Settings > "Ignore
  // in-store pickups"). Requires BOTH no shipping address and no resolved
  // buyer — a real resale order always ends up with a shipping address
  // (even pre-buyer-assignment), so this pair is a much safer signal for
  // "personal purchase" than a missing buyer alone.
  const PICKUP_IGNORE_PATTERN = 'No shipping address & no buyer (likely in-store pickup)';
  function matchedPickupIgnore(platform: string, addr: string | undefined, resolvedBuyerId: number | null): string | null {
    if (addr || resolvedBuyerId != null) return null;
    return pickupIgnorePlatforms.includes(platform) ? PICKUP_IGNORE_PATTERN : null;
  }

  // Don't drop blocked rows — quarantine them (ignoredByRule=true,
  // blockedAddressPattern set) so they show up on /orders/blocked for
  // user review and selective approval.
  const rows = dateFiltered;
  console.log(`[import] ${rows.length} rows after date filter`);

  // Fetch existing orders for this user, keyed by normalized order number
  const allExisting = await prisma.order.findMany({
    where: userId ? { userId } : { userId: null },
    select: {
      id: true,
      orderNumber: true,
      platform: true,
      itemDescription: true,
      sourceUrl: true,
      shippingAddress: true,
      userEditedFields: true,
      trackingNumbers: true,
      buyerId: true,
      cardId: true,
      salePrice: true,
      cost: true,
      shippingCost: true,
      taxAmount: true,
      subtotalAmount: true,
      merchandiseSubtotal: true,
      memberReward: true,
      cashbackAmount: true,
      cancelled: true,
      locked: true,
      notes: true,
      orderedAt: true,
      orderDate: true,
    },
  });
  // When a number is on two orders (a cancelled one and a live one), the live one, then the newest, takes the row.
  const existingByNorm = pickByOrderNumber(allExisting);

  const seenInBatch = new Set<string>();
  const toCreate: ImportRow[] = [];
  const toUpdate: { id: number; existing: typeof allExisting[0]; row: ImportRow }[] = [];
  let skipped = 0;
  let cancelledMarked = 0;
  let skippedCancelled = 0;
  let skippedNoMatch = 0;

  for (const r of rows) {
    const norm = normalize(r.orderNumber);
    // Orders without a number always create a new record
    if (!norm) {
      if (r.updateOnly === true) skippedNoMatch++;
      else toCreate.push(r);
      continue;
    }
    if (seenInBatch.has(norm)) {
      skipped++;
      continue;
    }
    seenInBatch.add(norm);

    const existing = existingByNorm.get(norm);
    if (existing) {
      // Cancelled import: mark existing order as cancelled (never un-cancel)
      if (r.cancelled === true) {
        if (existing.cancelled !== true) {
          cancelledMarked++;
        }
        toUpdate.push({ id: existing.id, existing, row: r });
      } else {
        toUpdate.push({ id: existing.id, existing, row: r });
      }
    } else if (r.cancelled === true) {
      // Cancelled row with no match: skip (do not create)
      skippedCancelled++;
    } else if (r.updateOnly === true) {
      // Update-only row with no match: nothing to fill, do not create
      skippedNoMatch++;
    } else if (!skipSet.has(norm)) {
      toCreate.push(r);
    } else {
      skipped++;
    }
  }

  // Orders that already have a bank charge linked: the bank has settled which card paid, so a page never swaps it.
  const updateIds = toUpdate.map(u => u.id);
  const chargedOrderIds = new Set(updateIds.length
    ? (await prisma.bankMatch.findMany({ where: { kind: 'order_charge', refId: { in: updateIds } }, select: { refId: true } })).map(m => m.refId)
    : []);

  // Build a last4 → cardId map so we can auto-assign a card on import when
  // the scraped payment-method line (paymentLast4) matches exactly one of
  // the user's saved cards. Cards without last4 set are ignored. If two
  // cards share the same last 4 digits, neither auto-assigns (ambiguous).
  const userCards = await prisma.creditCard.findMany({
    where: { userId: userId ?? null },
    select: { 
      id: true, 
      last4: true, 
      rewardsRate: true, 
      excludeShippingFromCashback: true,
      rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } },
      lastFours: {
        select: {
          last4: true
        }
      }
    },
  });
  
  // Create a map of all possible last-4s to card IDs (including both primary and additional)
  const last4ToCard = new Map<string, { id: number } & CardWithRates | null>();
  // Same physical card can have several saved entries at different bonus-rate
  // tiers (e.g. Amazon Store Card base/No-Rush/Amazon Day all share one
  // last4) — keep every candidate per last4 so an ambiguous match can still
  // be resolved by the scraped rate below, instead of just giving up.
  const last4ToCards = new Map<string, ({ id: number } & CardWithRates)[]>();
  
  for (const c of userCards) {
    // Add primary last-4 if it exists
    if (c.last4) {
      if (last4ToCard.has(c.last4)) last4ToCard.set(c.last4, null); // duplicate → don't auto-assign by last4 alone
      else last4ToCard.set(c.last4, { id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
      if (!last4ToCards.has(c.last4)) last4ToCards.set(c.last4, []);
      last4ToCards.get(c.last4)!.push({ id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
    }
    
    // Add additional last-4s from the lastFours relation
    for (const lf of c.lastFours) {
      if (lf.last4 && lf.last4 !== c.last4) {  // skip a copy of the primary last-4
        if (last4ToCard.has(lf.last4)) last4ToCard.set(lf.last4, null); // duplicate → don't auto-assign by last4 alone
        else last4ToCard.set(lf.last4, { id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
        if (!last4ToCards.has(lf.last4)) last4ToCards.set(lf.last4, []);
        last4ToCards.get(lf.last4)!.push({ id: c.id, rewardsRate: c.rewardsRate, rateHistory: c.rateHistory });
      }
    }
  }
  
  console.log(`[import] card auto-assign map: ${userCards.length} cards w/ last4, ${last4ToCard.size} unique, dups=${[...last4ToCard.entries()].filter(([, v]) => v === null).map(([k]) => k).join(',') || 'none'}`);

  const cardRateById = new Map(userCards.map(c => [c.id, { card: c, excludeShipping: c.excludeShippingFromCashback }]));

  function resolveCardId(r: ImportRow): number | null {
    if (r.cardId) return parseInt(r.cardId); // explicit wins
    if (r.paymentLast4) {
      const match = last4ToCard.get(r.paymentLast4);
      if (match) {
        console.log(`[import] auto-assign ${r.platform} #${r.orderNumber}: last4=${r.paymentLast4} → card ${match.id}`);
        return match.id;
      }
      if (last4ToCard.has(r.paymentLast4) && r.paymentRatePercent != null) {
        const candidates = last4ToCards.get(r.paymentLast4) ?? [];
        const rateMatch = candidates.find(c => ratesOn(c, r.orderDate).rewardsRate === r.paymentRatePercent);
        if (rateMatch) {
          console.log(`[import] auto-assign ${r.platform} #${r.orderNumber}: last4=${r.paymentLast4} ambiguous, resolved by scraped rate ${r.paymentRatePercent}% → card ${rateMatch.id}`);
          return rateMatch.id;
        }
        console.log(`[import] no card auto-assign for ${r.platform} #${r.orderNumber}: last4=${r.paymentLast4} duplicate, scraped rate ${r.paymentRatePercent}% matches no saved card's rewardsRate (${candidates.map(c => ratesOn(c, r.orderDate).rewardsRate).join('/')})`);
      } else {
        console.log(`[import] no card auto-assign for ${r.platform} #${r.orderNumber}: last4=${r.paymentLast4} (${last4ToCard.has(r.paymentLast4) ? 'duplicate, no rate scraped' : 'no saved card matches'})`);
      }
    } else {
      console.log(`[import] no paymentLast4 scraped for ${r.platform} #${r.orderNumber}`);
    }
    return null;
  }

  // Cashback isn't scraped — the extension doesn't know the user's card
  // rates. Compute it server-side from the resolved card so automated
  // imports get the same figure a human would see on the order detail page.
  function resolveCashback(r: ImportRow, cardId: number | null): number {
    if (r.cashbackAmount) return r.cashbackAmount; // explicit wins
    const card = cardId != null ? cardRateById.get(cardId) : null;
    // The rate in effect on the order's own date, not today's.
    const rate = card ? ratesOn(card.card, r.orderDate).rewardsRate : null;
    if (!card || !rate) return 0;
    return computeCashback(r.cost, r.shippingCost, 0, rate, card.excludeShipping, r.noRushBonusPercent ?? 0);
  }

  // Fields we track for sync-history diffs. Order matters only for stable
  // display in the UI.
  const DIFFED_FIELDS = [
    'platform', 'orderNumber', 'itemDescription', 'cost', 'shippingCost',
    'salePrice', 'buyerId', 'cardId', 'cashbackAmount', 'sourceUrl',
    'shippingAddress', 'trackingNumbers', 'merchandiseSubtotal', 'memberReward',
  ] as const;

  const [created, updated] = await Promise.all([
    Promise.all(
      toCreate.map(r => {
        const resolvedBuyerId = r.buyerId ? parseInt(r.buyerId) : matchBuyerId(r.shippingAddress);
        const blockedPattern = matchedBlockedPattern(r.shippingAddress) ?? matchedPickupIgnore(r.platform, r.shippingAddress, resolvedBuyerId);
        const resolvedCardId = resolveCardId(r);
        return prisma.order.create({
          data: {
            userId: userId ?? null,
            platform: r.platform,
            orderNumber: r.orderNumber || null,
            orderDate: new Date(r.orderDate),
            orderedAt: earlierTime(null, r.orderedAt) ?? null,
            itemDescription: isUselessDescription(r.itemDescription) ? null : r.itemDescription,
            cost: r.cost,
            shippingCost: r.shippingCost,
            taxAmount: r.taxAmount ?? null,
            subtotalAmount: r.taxAmount != null ? (r.subtotalAmount ?? null) : null,
            merchandiseSubtotal: r.merchandiseSubtotal ?? null,
            memberReward: costcoReward({ platform: r.platform, cost: r.cost }, costcoRate),
            salePrice: r.salePrice ?? null,
            buyerId: resolvedBuyerId,
            cardId: resolvedCardId,
            cashbackAmount: resolveCashback(r, resolvedCardId),
            sourceUrl: r.sourceUrl || null,
            shippingAddress: r.shippingAddress || null,
            trackingNumbers: r.trackingNumbers?.join(',') || null,
            skipAddressBlock: true,
            ignoredByRule: blockedPattern != null,
            blockedAddressPattern: blockedPattern,
            ...(r.noRushBonusPercent != null ? { delayedShipping: true, noRushBonusPercent: r.noRushBonusPercent } : {}),
          },
        });
      })
    ),
    Promise.all(
      toUpdate.map(({ id, existing, row: r }) => {
        const incomingTracking = r.trackingNumbers?.join(',') || null;
        // If the scrape brings a different tracking value than what we
        // have on file, reset trackingSubmittedToBg so autoSubmit
        // re-attempts. Without this, a scraper-discovered tracking on
        // an order that was previously marked submitted (e.g. the user
        // ran a one-time backfill, or an earlier scrape submitted an
        // older value) would never reach BG/BS.
        // Walmart store deliveries/pickups use the order number as the tracking
        // identifier — treat it as valid tracking so it doesn't get dropped.
        const isOrderNumberTracking = (t: string | null) => {
          if (!t || !existing.orderNumber) return false;
          const tNorm = t.replace(/\D/g, '');
          const oNorm = existing.orderNumber.replace(/\D/g, '');
          return tNorm.length > 0 && tNorm === oNorm;
        };
        // FedEx numbers are plain digits: 12 with a valid check digit, or 15
        // that are not this order's own number (Walmart's are 15 digits too).
        const isFedExTracking = (t: string) => t.split(',').some(p => isFedExNumber(p.trim()) && !isOrderNumberTracking(p.trim()));
        const isRealTracking = (t: string | null) => !!(t && (/TBA\d{10,}|1Z[A-Z0-9]{16}|9[0-9]{19,21}|55[0-9]{10,}/.test(t) || isFedExTracking(t)));
        // A cancelled order never gets tracking (it is only filled in: item, card, address).
        // An email (updateOnly, or one with its own ship / delivered dates) names one package: it adds to the
        // stored numbers instead of replacing them, so a multi-package order keeps every package. A page scrape
        // lists them all and still replaces.
        const fromEmail = r.updateOnly === true || !!r.deliveredEmailAt || !!(r.trackingShippedAt && Object.keys(r.trackingShippedAt).length);
        const union = fromEmail ? mergeEmailTracking(existing.trackingNumbers, incomingTracking, p => isRealTracking(incomingTracking) && isOrderNumberTracking(p)) : null;
        // Only a number that is new to the order resets the BG-submitted flag.
        const trackingMaterialChange = existing.cancelled !== true && isRealTracking(incomingTracking) && (union ? union.added : incomingTracking !== existing.trackingNumbers);
        const isValidTracking = (t: string | null) => isRealTracking(t) || isOrderNumberTracking(t);
        // Real tracking always wins. If incoming is empty / not-valid, leave
        // the existing value alone — used to detect "fake" order-number
        // tracking from the v1.1.43 extension bug and clear it on update,
        // but v1.1.49 stopped writing fake fallbacks and the one-shot
        // cleanup endpoint scrubbed legacy values. Anything order-number
        // shaped that's still in the DB now is a user's manual entry
        // (e.g. Walmart store delivery), so don't touch it.
        const resolvedTracking = isValidTracking(incomingTracking)
          ? (union ? union.list : incomingTracking)
          : isValidTracking(existing.trackingNumbers)
            ? undefined
            : (incomingTracking ?? undefined);
        // Per-field user-edit protection: a hand-edited field (recorded in
        // userEditedFields) is frozen, but an unrelated edit (e.g. cardId)
        // must never freeze shippingAddress — and a real address change
        // re-fires the buyer re-match against the NEW address.
        const syncFieldUpdate = resolveOrderSyncFields(existing, r, matchBuyerId);
        const resolvedBuyerId = syncFieldUpdate.resolvedBuyerId;
        // A card changed on the shop after the order was saved replaces the stored one, unless the card was set by hand or
        // a charge is already linked to the order (the bank has the final word on which card paid).
        const swapTo = r.replaceCard && existing.cardId != null && !parseUserEditedFields(existing.userEditedFields).includes('cardId')
          && !chargedOrderIds.has(id) ? resolveCardId(r) : null;
        const cardSwapped = swapTo != null && swapTo !== existing.cardId;
        const resolvedCardId = cardSwapped ? swapTo : existing.cardId ?? resolveCardId(r);
        if (cardSwapped) console.log(`[import] card changed on page for ${r.platform} #${r.orderNumber}: card ${existing.cardId} -> ${swapTo}`);
        return prisma.order.update({
          where: { id },
          data: {
            // Upgrade platform from 'Other' (BFMR imports) to the real retailer when scraped
            ...(existing.platform === 'Other' && r.platform !== 'Other' ? { platform: r.platform } : {}),
            itemDescription: isUselessDescription(existing.itemDescription)
              ? (isUselessDescription(r.itemDescription) ? null : r.itemDescription)
              // a category placeholder ("Laptops (2 items)") gives way to a real title, unless hand-edited
              : isPlaceholderDescription(existing.itemDescription) && !isReplaceableDescription(r.itemDescription)
                  && !parseUserEditedFields(existing.userEditedFields).includes('itemDescription')
                ? r.itemDescription
                : existing.itemDescription,
            // Order time: filled, or moved earlier; never later.
            ...(earlierTime(existing.orderedAt, r.orderedAt) ? { orderedAt: earlierTime(existing.orderedAt, r.orderedAt) } : {}),
            sourceUrl: existing.sourceUrl ?? (r.sourceUrl || null),
            shippingAddress: syncFieldUpdate.resolvedShippingAddress,
            trackingNumbers: resolvedTracking,
            salePrice: existing.salePrice ?? r.salePrice,
            buyerId: resolvedBuyerId,
            cardId: resolvedCardId,
            cost: (existing.cost !== 0 && existing.cost != null) ? existing.cost : r.cost,
            shippingCost: (existing.shippingCost !== 0 && existing.shippingCost != null) ? existing.shippingCost : r.shippingCost,
            // Tax is only ever filled in, never overwritten (a hand-edited or earlier value wins). `cost` is untouched.
            ...(existing.cancelled !== true && existing.taxAmount == null && r.taxAmount != null ? { taxAmount: r.taxAmount, subtotalAmount: r.subtotalAmount ?? null } : {}),
            // Same for the Costco merchandise subtotal; the reward is re-figured from it below.
            ...(existing.cancelled !== true && existing.merchandiseSubtotal == null && r.merchandiseSubtotal != null ? { merchandiseSubtotal: r.merchandiseSubtotal } : {}),
            // The cashback follows a swapped card, unless it was typed by hand.
            cashbackAmount: cardSwapped && !parseUserEditedFields(existing.userEditedFields).includes('cashbackAmount')
              ? resolveCashback(r, resolvedCardId)
              : existing.cashbackAmount !== 0 ? existing.cashbackAmount : resolveCashback(r, resolvedCardId),
            skipAddressBlock: true,
            ...(r.cancelled === true ? { cancelled: true } : {}),
            ...(trackingMaterialChange ? { trackingSubmittedToBg: false } : {}),
            // A cancelled order keeps its zeroed money (out of P&L) and gets no tracking; the real total goes into its notes.
            ...(existing.cancelled === true ? { ...cancelledOrderMoney(existing, r.cost), trackingNumbers: undefined } : {}),
            ...(r.noRushBonusPercent != null ? { delayedShipping: true, noRushBonusPercent: r.noRushBonusPercent } : {}),
          },
        });
      })
    ),
  ]);

  // Unlocked orders this import just flipped to cancelled: release their group links like a cancel email
  // does, then lower BG once for the whole import, after the writes.
  if (userId != null) {
    const released: ReleasedLink[] = [];
    for (const { id, existing, row } of toUpdate) {
      if (row.cancelled !== true || existing.cancelled === true || existing.locked) continue;
      try {
        released.push(...await releaseCancelledOrder(id));
      } catch (e) {
        console.error('[import] releasing cancelled order links failed:', String(e).slice(0, 160));
      }
    }
    if (released.length) await reduceAfterCancel(userId, released).catch(() => []);
  }

  // New blocked Amazon imports often carry only an email summary ("Electronics (1 items)"): ask for the real items. Details only; the rows stay blocked.
  if (userId != null && created.some(o => o.blockedAddressPattern != null && o.platform === 'Amazon')) {
    import('@/lib/darkbloomPurchaseService').then(m => m.fetchBlockedItems(userId, created.filter(o => o.blockedAddressPattern != null).map(o => o.id)))
      .catch(e => console.error('[blocked-items] queue failed:', String(e).slice(0, 120)));
  }
  // The Costco Executive reward follows the money the update just filled in (cost, tax, subtotal, a
  // cancel); a reward the user typed is left alone.
  for (const o of updated) {
    if (!isCostco(o.platform) && o.memberReward == null) continue;
    const v = await syncMemberReward(o.id, costcoRate);
    if (v !== undefined) o.memberReward = v;
  }

  // Count "verified" — orders that hit the update path but had zero field
  // changes. This is so the extension banner can say "verified" instead of
  // "updated" when nothing actually changed.
  let verifiedCount = 0;
  let updatedWithChangesCount = 0;
  for (let i = 0; i < toUpdate.length; i++) {
    const { existing } = toUpdate[i];
    const updatedOrder = updated[i];
    let changed = false;
    for (const f of DIFFED_FIELDS) {
      const before = (existing as Record<string, unknown>)[f];
      const after  = (updatedOrder as Record<string, unknown>)[f];
      const a = before instanceof Date ? before.toISOString() : before;
      const b = after  instanceof Date ? after.toISOString()  : after;
      if (a !== b) { changed = true; break; }
    }
    if (changed) updatedWithChangesCount++; else verifiedCount++;
  }

  // Persist a sync-history event so the user can see what was touched.
  // Only logs when at least one row was created or updated — skipped-only
  // calls (polling no-ops) are noise.
  let eventId: number | null = null;
  if (created.length || updated.length) {
    const platforms = new Set<string>();
    for (const r of [...toCreate, ...toUpdate.map(u => u.row)]) platforms.add(r.platform);
    const platform = platforms.size === 1 ? [...platforms][0] : 'Mixed';

    const orderChanges: { orderId: number; orderNumber: string | null; action: string; changedFields: string }[] = [];

    // Fire-and-forget delivery photo downloads. Signed URLs expire (Amazon
    // 3-day TTL, Walmart proxy similar), so we grab them now while they're
    // still valid. Idempotent on the server side — won't double-attach.
    // Log every URL arrival (+ a summary count when none) so we can tell
    // from docker logs alone whether the extension is sending them.
    const photoRows = [...toCreate, ...toUpdate.map(u => u.row)].filter(r => r.deliveryPhotoUrl || r.deliveryPhotoBase64);
    if (photoRows.length > 0) {
      console.log(`[import] ${photoRows.length} rows with delivery photo: ${photoRows.map(r => `${r.platform} ${r.orderNumber}${r.deliveryPhotoBase64 ? ' (bytes)' : ' (url)'}`).join(', ')}`);
    } else if (rawRows.length > 0) {
      console.log(`[import] no delivery photo on any of ${rawRows.length} rows (extension didn't extract)`);
    }
    for (let i = 0; i < toCreate.length; i++) {
      const row = toCreate[i];
      const order = created[i];
      // Capture when we have either a URL the server can fetch (Amazon S3)
      // OR inline base64 bytes already fetched by the extension (Walmart).
      if (order?.id && (row.deliveryPhotoUrl || row.deliveryPhotoBase64)) {
        void captureDeliveryPhoto(order.id, row.deliveryPhotoUrl, row.platform, row.deliveryPhotoBase64, row.deliveryPhotoMime);
      }
    }
    for (let i = 0; i < toUpdate.length; i++) {
      const { row } = toUpdate[i];
      const order = updated[i];
      // Capture when we have either a URL the server can fetch (Amazon S3)
      // OR inline base64 bytes already fetched by the extension (Walmart).
      if (order?.id && (row.deliveryPhotoUrl || row.deliveryPhotoBase64)) {
        void captureDeliveryPhoto(order.id, row.deliveryPhotoUrl, row.platform, row.deliveryPhotoBase64, row.deliveryPhotoMime);
      }
    }

    for (let i = 0; i < toCreate.length; i++) {
      const row = toCreate[i];
      const newOrder = created[i];
      const fields: Record<string, [unknown, unknown]> = {};
      for (const f of DIFFED_FIELDS) {
        // Read the value from the row so the diff reflects what the importer
        // actually intended (post-isUseless filter applied at write time isn't
        // worth re-deriving here; show the raw input).
        const v =
          f === 'trackingNumbers' ? (row.trackingNumbers?.join(',') || null)
          : (row as Record<string, unknown>)[f];
        if (v !== undefined && v !== null && v !== '' && v !== 0) {
          fields[f] = [null, v];
        }
      }
      orderChanges.push({
        orderId: newOrder.id,
        orderNumber: newOrder.orderNumber,
        action: 'created',
        changedFields: JSON.stringify(fields),
      });
    }

    for (let i = 0; i < toUpdate.length; i++) {
      const { existing, row } = toUpdate[i];
      const updatedOrder = updated[i];
      const fields: Record<string, [unknown, unknown]> = {};
      for (const f of DIFFED_FIELDS) {
        const before = (existing as Record<string, unknown>)[f];
        const after  = (updatedOrder as Record<string, unknown>)[f];
        // Normalize date/Decimal-ish to JSON-comparable scalars
        const a = before instanceof Date ? before.toISOString() : before;
        const b = after  instanceof Date ? after.toISOString()  : after;
        if (a !== b) fields[f] = [a ?? null, b ?? null];
      }
      if (Object.keys(fields).length > 0) {
        orderChanges.push({
          orderId: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
          action: 'updated',
          changedFields: JSON.stringify(fields),
        });
      }
    }

    const event = await prisma.syncEvent.create({
      data: {
        userId: userId ?? null,
        platform,
        scraped: rawRows.length,
        imported: created.length,
        updated: updated.length,
        skipped,
        orderChanges: { create: orderChanges },
      },
      select: { id: true },
    });
    eventId = event.id;
  }

  // Auto-submit newly-arrived tracking numbers to buying groups (fire and forget)
  void (async () => {
    try {
      const candidateIds = [
        ...created.filter(o => o.trackingNumbers).map(o => o.id),
        ...updated.filter(o => o.trackingNumbers && !o.trackingSubmittedToBg).map(o => o.id),
      ];
      console.log(`[bg-submit/import] candidates: ${candidateIds.length} (${created.filter(o => o.trackingNumbers).length} created, ${updated.filter(o => o.trackingNumbers && !o.trackingSubmittedToBg).length} updated)`);
      await autoSubmitTrackingForOrders(userId ?? null, candidateIds, 'import');

      // Auto-link BFMR reservations that were waiting on these orders —
      // covers the "reservation synced before the order was scraped" gap
      // where sync-reservations couldn't link because the order didn't
      // exist yet. Scoped to just the rows this import touched.
      const touchedIds = [...created.map(o => o.id), ...updated.map(o => o.id)];
      if (touchedIds.length > 0) {
        const linked = await autoLinkBfmrReservations(userId ?? null, touchedIds);
        if (linked > 0) console.log(`[import] auto-linked ${linked} BFMR reservation(s) to imported orders`);
        // Then match what is still unlinked to an open reservation or commitment by item name.
        // Only orders created by this import, and orders whose placeholder name ("Apple (2 items)") this
        // import replaced with the real one: other updated or re-checked rows (a full sync) are never auto-linked.
        const named = new Map<number, number>();
        for (let i = 0; i < toUpdate.length; i++) {
          const before = toUpdate[i].existing.itemDescription;
          if (!isReplaceableDescription(before) || isReplaceableDescription(updated[i].itemDescription)) continue;
          const count = /\((\d{1,3}) items?\)$/i.exec(before ?? '');
          named.set(updated[i].id, count ? Number(count[1]) : 0);
        }
        const itemCounts = new Map([...named].filter(([, n]) => n > 0));
        // The commitment may have been made just before the order and not synced yet: refresh the
        // sources first (throttled, capped, never blocks the match).
        const toMatch = [...created.map(o => o.id), ...named.keys()];
        if (userId != null && toMatch.length > 0) await resyncCommitmentSources(userId);
        const matched = await matchOrdersToCommitments(userId ?? null, [...created.map(o => o.id), ...named.keys()], undefined, undefined, itemCounts)
          .catch(e => { console.warn('[import] commitment match failed:', String(e).slice(0, 160)); return null; });
        if (matched) await alertCouldNotLink(userId ?? null, matched);
        // An order still without a group (cancelled and locked ones too): the shipping rules already ran on its
        // address, so this tries the item against the group deals. Sets only an empty group.
        await fillGroups(userId ?? null, { orderIds: touchedIds }, true).catch(e => console.warn('[import] group fill failed:', String(e).slice(0, 160)));
      }

      // BFMR tracking is NOT submitted from this import path (matching by
      // order_id alone can put a tracking on the wrong row when shipments
      // split). It is handled after Amazon page capture instead, by
      // lib/bfmrAutoSubmit.ts: only packages the package matcher decides are
      // an exact, quantity-aware fit are sent, and only when the
      // `bfmr_auto_submit` setting is `on` (default `plan` just logs).
      // Manual submission is still /api/bfmr/submit-reservation-tracking.
    } catch { /* don't let tracking submission failure affect import */ }
  })();

  // Delivery and ship dates the rows carry (Amazon / Walmart delivered, shipping-email dates). Only for orders
  // this import created or matched, and only when it knows whose they are.
  if (userId != null) {
    const handled = [...toCreate, ...toUpdate.map(u => u.row)];
    const existingTracking = new Map(toUpdate.map(u => [u.row, String(u.existing.trackingNumbers ?? '').split(',').map(s => s.trim()).filter(Boolean)]));
    // A delivered email's row date is the email's own send time, so a matched order's own date is the floor.
    const existingOrderDate = new Map(toUpdate.map(u => [u.row, u.existing.orderDate]));
    await recordImportSignals(userId, handled
      .filter(r => r.deliveredText || r.deliveredEmailAt || (r.trackingShippedAt && Object.keys(r.trackingShippedAt).length))
      .map(r => ({
        platform: r.platform,
        orderNumber: r.orderNumber,
        orderDate: existingOrderDate.get(r)?.toISOString() ?? r.orderDate,
        trackingNumbers: deliveredNumbers({
          hasPageText: !!r.deliveredText,
          emailNumbers: r.deliveredEmailNumbers,
          rowNumbers: r.trackingNumbers ?? [],
          storedNumbers: existingTracking.get(r) ?? [],
        }),
        deliveredText: r.deliveredText,
        deliveredEmailAt: r.deliveredEmailAt,
        trackingShippedAt: r.trackingShippedAt,
      })));
  }

  // The merchant's expected delivery a page row carries (Walmart / Amazon pages from the browser extension).
  if (userId != null) {
    const wanted = [...toCreate, ...toUpdate.map(u => u.row)].filter(r => r.expectedText && (r.platform === 'Walmart' || r.platform === 'Amazon') && r.orderNumber);
    for (const platform of ['Walmart', 'Amazon'] as const) {
      const mine = wanted.filter(r => r.platform === platform);
      if (mine.length) await recordExpectedFromText(userId, platform === 'Walmart' ? 'walmart-page' : 'amazon-page', mine.map(r => ({ orderNumber: r.orderNumber, text: r.expectedText })), new Date());
    }
  }

  // The import is done: trigger the debounced books run now, not at the start of the request.
  scheduleBooksReconcile(userId);
  return new Response(JSON.stringify({ imported: created.length, updated: updatedWithChangesCount, verified: verifiedCount, skipped, cancelledMarked, skippedCancelled, skippedNoMatch, eventId }), {
    status: 201,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
  } catch (e) {
    reportRouteFailure('app/api/import/route.ts', e);
    console.error('[import] error:', e);
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }
}
