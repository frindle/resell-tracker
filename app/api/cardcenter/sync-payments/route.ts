import { prisma, getSetting } from '@/lib/db';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { ccApiFetch, ccJson, errCause, CcPayment } from '@/lib/cardcenter';
import { recordGroupPayment, paymentDay, cardNetPrice } from '@/lib/groupPayments';
import { NextRequest } from 'next/server';
import { uniqueSuffixCard } from '@/lib/ccCodeMatch';
import { RECONCILED_KEY, parseReconciled, planFetches, nextReconciled, payKey, nextDueAt } from '@/lib/ccReconciled';

const STATUS_SEGMENT: Record<string, string> = {
  Waiting: 'Scheduled',
  Sent: 'Sent',
  Completed: 'Completed',
};

interface ListPayment {
  id?: number;
  name: string;
  receivedOn: string;
  sendOn?: string;
  amount: number;
  status: string;
  paidBy: { id: number };
}

function paymentDetailPath(p: ListPayment, sellerId: string): string {
  // Sent/Completed payments carry a numeric id — use /Api/Payments/{id}.
  // The composite {status}/{buyerId}/{sellerId}/{date} URL 404s for
  // Completed payments (confirmed 2026-07-12: every Completed detail
  // fetch failed, so completed payments never matched). Waiting payments
  // have no id, so the composite URL is the only option for those.
  if (p.id != null) return `/Api/Payments/${p.id}`;
  const nameMatch = p.name.match(/^P\d+-(\d{4})(\d{2})(\d{2})$/);
  if (nameMatch) {
    const [, year, month, day] = nameMatch;
    const segment = STATUS_SEGMENT[p.status] ?? 'Scheduled';
    return `/Api/Payments/${segment}/${p.paidBy.id}/${sellerId}/${year}-${month}-${day}`;
  }
  return `/Api/Payments/${encodeURIComponent(p.name)}`;
}

export async function POST(req: NextRequest) {
  try {
    const sessionUid = await getSessionUserId();
    const uid = resolveExtensionUserId(req, sessionUid);
    scheduleBooksReconcile(uid);

    const [emailSetting, passwordSetting] = await Promise.all([
      getSetting(uid, 'cc_email'),
      getSetting(uid, 'cc_password'),
    ]);
    if (!emailSetting?.value || !passwordSetting?.value) {
      return Response.json({ updated: 0, message: 'CardCenter credentials not configured' });
    }

    // Resolve seller ID — try cached setting first, then reservations
    let sellerId = (await getSetting(uid, 'cc_seller_id'))?.value ?? '';
    if (!sellerId) {
      try {
        const rRes = await ccApiFetch(uid, emailSetting.value, passwordSetting.value, '/Api/Reservations');
        if (rRes.ok) {
          const rData = await rRes.json() as { items?: { seller: { id: number } }[] } | { seller: { id: number } }[];
          const items = Array.isArray(rData) ? rData : (rData.items ?? []);
          if (items.length > 0) sellerId = String(items[0].seller.id);
        }
      } catch { /* no sellerId */ }
    }
    if (sellerId && uid !== null) {
      await prisma.setting.upsert({
        where: { userId_key: { userId: uid, key: 'cc_seller_id' } },
        update: { value: sellerId },
        create: { userId: uid, key: 'cc_seller_id', value: sellerId },
      }).catch(() => { /* non-fatal */ });
    }

    if (!sellerId) return Response.json({ updated: 0, message: 'Could not resolve seller ID' });

    // Fetch all payments across all statuses. Paginate — the Completed
    // list grows unbounded, and reading only the first page silently
    // dropped older/newer completed payments (P1056-20260703 never got
    // matched because of this), leaving their orders stuck unpaid.
    const allPayments: ListPayment[] = [];
    for (const apiStatus of ['Scheduled', 'Sent', 'Completed']) {
      try {
        let count = 0;
        let pageToken = '';
        do {
          const params = new URLSearchParams({ status: apiStatus, paidTo: sellerId });
          if (pageToken) params.set('pageToken', pageToken);
          const res = await ccApiFetch(uid, emailSetting.value, passwordSetting.value, `/Api/Payments?${params}`);
          if (!res.ok) {
            console.warn(`[cc/sync-payments] list status=${apiStatus} failed: HTTP ${res.status}`);
            break;
          }
          const data = await ccJson<{ items?: ListPayment[]; nextPageToken?: string }>(res, `Payments?status=${apiStatus}`);
          allPayments.push(...(data.items ?? []));
          count += data.items?.length ?? 0;
          pageToken = data.nextPageToken ?? '';
        } while (pageToken);
        console.log(`[cc/sync-payments] list status=${apiStatus}: ${count} payments`);
      } catch (e) {
        console.warn(`[cc/sync-payments] list status=${apiStatus} threw: ${errCause(e)}`);
      }
    }

    // Completed payments an earlier run fully reconciled are not fetched again; ?full=1 fetches everything.
    const full = new URL(req.url).searchParams.get('full') === '1';
    const prevReconciled = parseReconciled((await getSetting(uid, RECONCILED_KEY))?.value);
    const plan = planFetches(allPayments, new Set(prevReconciled), full);
    const reconciledNow: string[] = [];
    const notReconciled: string[] = [];
    let unmatchedTotal = 0;
    let matchedTotal = 0;

    let totalUpdated = 0;
    // Track every order touched across all payment iterations so we can
    // do one rollup pass at the end. Per-payment bgPaidAmount writes
    // would otherwise overwrite each other when an order spans multiple
    // payments. Rolling up after fixes that and lets us also set
    // order.salePrice to the sum of all per-card paid values.
    const touchedOrderIds = new Set<number>();

    // For each payment: fetch detail (works for all statuses), match by listing.id → ccGiftCardId
    for (const p of plan.fetch) {
      try {
        const path = paymentDetailPath(p, sellerId);
        const res = await ccApiFetch(uid, emailSetting.value, passwordSetting.value, path);
        if (!res.ok) {
          console.warn(`[cc/sync-payments] detail fetch for ${p.name} (${p.status}) failed: HTTP ${res.status} ${path}`);
          continue;
        }
        const detail = await ccJson<CcPayment>(res, `Payments detail ${p.name}`);
        const listings = detail.listings ?? [];
        if (listings.length === 0) continue;

        // receivedOn is the scheduled date for Waiting payments and the
        // actual date for Sent/Completed. Stamp it as overdueAt for ALL
        // statuses: isOverdue() only flags past dates, so a future
        // scheduled date renders as Pending — and when CC reschedules a
        // payment, this refreshes a stale (now-past) overdueAt to the new
        // date instead of leaving the order stuck on Overdue.
        // CC's receivedOn is bare "YYYY-MM-DD"; anchor noon UTC so it
        // doesn't render as previous day in US timezones.
        let overdueAt: Date | null = null;
        if (p.receivedOn) {
          // receivedOn PRESENT: use it, unchanged. Do NOT touch the name here.
          overdueAt = new Date(`${p.receivedOn}T12:00:00Z`);
        } else {
          // receivedOn MISSING: fall back to the date embedded in the payment name
          // (e.g. "P1056-20260914" -> 2026-09-14).
          const nameMatch = p.name.match(/^P\d+-(\d{4})(\d{2})(\d{2})$/);
          if (nameMatch) {
            const [, y, mo, d] = nameMatch;
            overdueAt = new Date(`${y}-${mo}-${d}T12:00:00Z`);
            console.warn(`[cc/sync-payments] payment ${p.name}: missing receivedOn, using name-embedded date ${y}-${mo}-${d}`);
          } else {
            console.warn(`[cc/sync-payments] payment ${p.name}: no receivedOn and no date in name — order may stick unpaid`);
          }
        }

        // Two IDs per listing — both meaningful:
        //   listing.id            — the listing ID (e.g. 9045043). Payment is tied to a listing.
        //                            A card can be re-listed, so it can have multiple listings
        //                            over time, each with its own payment.
        //   listing.giftCard.id   — the gift card ID (e.g. 8232432). Card identity, stable.
        // Match preference: ccListingId (most precise) → ccGiftCardId (card-level
        // fallback, useful for cards submitted before we started persisting listing
        // IDs) → code-suffix → merchant+value.
        const amountByListingId = new Map<string, number>();
        const amountByGiftCardId = new Map<string, number>();
        type ListingInfo = { code: string | undefined; amount: number; net: number | undefined; brandName: string; value: number; listingId: string; giftCardId: string };
        const infoByListingId = new Map<string, ListingInfo>();
        for (const l of listings) {
          const giftCardId = String(l.listing.giftCard?.id ?? '');
          const listingId = String(l.listing.id);
          if (!listingId) continue;
          amountByListingId.set(listingId, l.amount);
          if (giftCardId) amountByGiftCardId.set(giftCardId, l.amount);
          infoByListingId.set(listingId, {
            code: l.listing.giftCard?.code,
            amount: l.amount,
            net: cardNetPrice(l.amount, l.listing.purchasePrice),
            brandName: l.listing.brand?.name ?? '',
            value: l.listing.value,
            listingId,
            giftCardId,
          });
        }

        // Primary path: ccListingId (precise — match the exact sale event).
        const byListing = await prisma.giftCard.findMany({
          where: { ccListingId: { in: Array.from(amountByListingId.keys()) }, order: { userId: uid } },
          select: { id: true, ccGiftCardId: true, ccListingId: true, ccPurchasePrice: true, orderId: true, cardNumber: true, merchant: true, value: true },
        });
        const matchedListingIds = new Set(byListing.map(gc => gc.ccListingId));

        // Secondary path: ccGiftCardId — covers cards submitted before
        // ccListingId was being persisted, and one-card-one-listing cases.
        // Filter out giftCardIds whose listing already matched via the
        // precise path.
        const giftCardIdsForFallback = [...amountByGiftCardId.keys()].filter(gid => {
          const info = [...infoByListingId.values()].find(v => v.giftCardId === gid);
          return info && !matchedListingIds.has(info.listingId);
        });
        const byCard = await prisma.giftCard.findMany({
          where: { ccGiftCardId: { in: giftCardIdsForFallback }, order: { userId: uid } },
          select: { id: true, ccGiftCardId: true, ccListingId: true, ccPurchasePrice: true, orderId: true, cardNumber: true, merchant: true, value: true },
        });

        // Repair pass: cards submitted before the ccGiftCardId → ccListingId
        // transition (#23) sometimes stored the LISTING id inside the
        // ccGiftCardId column. Detect that by seeing whether a card's
        // ccGiftCardId actually matches an incoming listing.id (not a
        // gift-card id). When found: move the value to ccListingId and
        // populate ccGiftCardId from the listing's gift card.
        const listingIdsHere = new Set(Array.from(amountByListingId.keys()));
        const byListingIdInWrongCol = await prisma.giftCard.findMany({
          where: { ccGiftCardId: { in: Array.from(listingIdsHere) }, order: { userId: uid } },
          select: { id: true, ccGiftCardId: true, ccListingId: true, ccPurchasePrice: true, orderId: true, cardNumber: true, merchant: true, value: true },
        });
        for (const gc of byListingIdInWrongCol) {
          const listingId = gc.ccGiftCardId ?? '';
          const info = infoByListingId.get(listingId);
          if (!info) continue;
          const correctGiftCardId = info.giftCardId || null;
          console.log(`[cc/sync-payments] repairing giftCard ${gc.id}: ccGiftCardId "${listingId}" was a listing id → moving to ccListingId, setting ccGiftCardId=${correctGiftCardId}`);
          await prisma.giftCard.update({
            where: { id: gc.id },
            data: {
              ccListingId: listingId,
              ccGiftCardId: correctGiftCardId,
            },
          });
          // Fold into the merged list so downstream logic treats it as matched
          gc.ccListingId = listingId;
          gc.ccGiftCardId = correctGiftCardId;
        }

        let giftCards = [
          ...byListing,
          ...byCard.filter(c => !byListing.some(b => b.id === c.id)),
          ...byListingIdInWrongCol.filter(c =>
            !byListing.some(b => b.id === c.id) &&
            !byCard.some(b => b.id === c.id)
          ),
        ];

        const matchedListingIdSet = new Set<string>(matchedListingIds as Set<string>);
        for (const gc of byCard) {
          const info = [...infoByListingId.values()].find(v => v.giftCardId === gc.ccGiftCardId);
          if (info) matchedListingIdSet.add(info.listingId);
        }
        for (const gc of byListingIdInWrongCol) {
          if (gc.ccListingId) matchedListingIdSet.add(gc.ccListingId);
        }
        const unmatchedListings = [...infoByListingId.entries()].filter(([lid]) => !matchedListingIdSet.has(lid));
        let backfilled = 0;
        let writesOk = true;
        if (unmatchedListings.length > 0) {
          const orphans = await prisma.giftCard.findMany({
            where: { ccGiftCardId: null, order: { userId: uid } },
            select: { id: true, ccGiftCardId: true, ccPurchasePrice: true, orderId: true, cardNumber: true, merchant: true, value: true, ccSubmittedAt: true },
          });
          // Track which orphan IDs we've consumed across the loop so a
          // second listing of the same brand+value doesn't double-match.
          const consumed = new Set<number>();
          for (const [lid, { code, amount, net, brandName, value, listingId, giftCardId }] of unmatchedListings) {
            // A fee / clawback line belongs to a card an earlier payment paid; it never identifies a new card.
            if (amount < 0) continue;
            const codeStripped = code ? code.replace(/^…/, '') : '';
            const available = orphans.filter(o => !consumed.has(o.id));

            // Tier 1: code-suffix match against stored cardNumber.
            // A suffix that fits several cards identifies none of them.
            const byCode = uniqueSuffixCard(available, codeStripped);
            if (byCode.candidates > 1) {
              console.warn(`[cc/sync-payments] listing ${listingId}: code suffix fits ${byCode.candidates} orphan cards, left unmatched`);
            }
            let match = byCode.card ?? undefined;
            let how = 'code';

            // Tier 2: merchant + face value uniqueness.
            //
            // Only cards that were actually SUBMITTED to CardCenter are
            // eligible here. Brand + face value is not identity — without
            // this filter, a card the user had merely typed into the order
            // (never uploaded to CC) would get a CC gift-card id, listing id
            // and purchasePrice stamped onto it the moment any unrelated
            // payment listing for the same brand/denomination came back
            // unmatched. That is where the phantom "CC card id on an order
            // with no uploaded card" comes from: the ID is written before —
            // in fact, entirely without — a corresponding card ever being
            // created on CC's side. Tier 1 (code-suffix) needs no such guard:
            // matching the actual card code IS proof of identity.
            if (!match) {
              const byMerchantValue = available.filter(o =>
                o.ccSubmittedAt != null &&
                o.merchant.toLowerCase() === brandName.toLowerCase() && Math.abs(o.value - value) < 0.01
              );
              if (byMerchantValue.length === 1) {
                match = byMerchantValue[0];
                how = 'merchant+value';
              } else if (byMerchantValue.length > 1) {
                console.log(`[cc/sync-payments] listing ${listingId}: ${byMerchantValue.length} orphans match merchant+value, ambiguous, skipping`);
              }
            }

            if (match) {
              await prisma.giftCard.update({
                where: { id: match.id },
                data: { ccGiftCardId: giftCardId || null, ccListingId: listingId, ccPurchasePrice: net ?? amount },
              });
              consumed.add(match.id);
              giftCards.push({ ...match, ccGiftCardId: giftCardId || null, ccListingId: listingId, ccPurchasePrice: net ?? amount });
              console.log(`[cc/sync-payments] back-fill orphan giftCard ${match.id} via ${how}`);
              // Avoid double-counting in lid loop
              void lid;
              backfilled++;
            }
          }
        }
        // Counts only. A Completed payment is reconciled when every listing matched a card and every write went through.
        const stillUnmatched = unmatchedListings.length - backfilled;
        matchedTotal += listings.length - stillUnmatched;
        unmatchedTotal += stillUnmatched;
        console.log(`[cc/sync-payments] payment ${p.name}: ${listings.length} listings, ${stillUnmatched} unmatched`);

        if (giftCards.length === 0) { if (p.status === 'Completed') notReconciled.push(payKey(p)); continue; }

        // For each matched card, resolve which payment-listing belongs to
        // it: prefer ccListingId (precise), fall back to ccGiftCardId.
        // Then back-fill ccPurchasePrice and ccListingId where missing.
        // `amount` is what THIS payment paid for the card (negative for a fee or clawback line on a card an earlier payment paid);
        // `net` is the card's price after all CC adjustments (the listing's purchasePrice), what ccPurchasePrice holds.
        function amountFor(gc: { ccListingId?: string | null; ccGiftCardId?: string | null }): { amount: number | undefined; net: number | undefined; listingId: string | undefined } {
          if (gc.ccListingId) {
            const amt = amountByListingId.get(gc.ccListingId);
            if (amt != null) return { amount: amt, net: infoByListingId.get(gc.ccListingId)?.net, listingId: gc.ccListingId };
          }
          if (gc.ccGiftCardId) {
            const info = [...infoByListingId.values()].find(v => v.giftCardId === gc.ccGiftCardId);
            if (info) return { amount: info.amount, net: info.net, listingId: info.listingId };
          }
          return { amount: undefined, net: undefined, listingId: undefined };
        }

        for (const gc of giftCards) {
          const { amount, net, listingId } = amountFor(gc);
          if (amount == null) continue;
          const patch: Record<string, unknown> = {};
          const price = net ?? (amount >= 0 ? amount : undefined);
          if (price == null) {
            // a fee line the API gives no net for: leave the card's price alone
          } else if (gc.ccPurchasePrice == null) {
            patch.ccPurchasePrice = price;
          } else if (Math.abs(gc.ccPurchasePrice - price) > 0.005) {
            // CC adjusted the paid value after we first stored it
            // (e.g. they re-priced the offer or applied a correction).
            // Log the delta + update so the per-card "Paid" column
            // reflects the new amount.
            console.log(`[cc/payment-delta] giftCard ${gc.id} (listing ${listingId ?? '?'}): $${gc.ccPurchasePrice} → $${price}`);
            patch.ccPurchasePrice = price;
          }
          if (!gc.ccListingId && listingId) patch.ccListingId = listingId;
          // Track payment lifecycle state per card. Rollup below counts
          // Sent/Completed toward bgPaidAmount immediately; Waiting only
          // once its scheduled date (ccPaymentDueAt) has passed — CC is
          // manual about flipping Waiting→Sent, so the money typically
          // arrives on schedule while the status lags.
          // A fee / clawback line (negative) is not this card's payment: its status, name and due date stay with the payment that paid it.
          if (amount >= 0) {
            patch.ccPaymentStatus = p.status;
            patch.ccPaymentName = p.name;
            if (overdueAt) patch.ccPaymentDueAt = overdueAt;
          }
          if (Object.keys(patch).length) {
            await prisma.giftCard.update({ where: { id: gc.id }, data: patch });
          }
        }

        const amountByOrderId = new Map<number, number>();
        const paidOrderIds = new Set<number>(); // orders with a normal (positive) line in this payment
        for (const gc of giftCards) {
          const { amount } = amountFor(gc);
          if (amount == null) continue;
          amountByOrderId.set(gc.orderId, (amountByOrderId.get(gc.orderId) ?? 0) + amount);
          if (amount >= 0) paidOrderIds.add(gc.orderId);
        }

        // Keep the payment itself (total, day, orders) for the bank matcher; a failure here never stops the sync.
        if (uid !== null) {
          await recordGroupPayment(uid, 'cardcenter', p.name, detail.amount ?? p.amount, paymentDay(p.receivedOn, p.name, detail.sendOn ?? p.sendOn), amountByOrderId)
            .catch(e => { writesOk = false; console.warn(`[cc/sync-payments] payment ${p.name}: not saved for bank matching: ${errCause(e)}`); });
        }

        await Promise.all(
          Array.from(amountByOrderId.entries()).map(([orderId]) => {
            touchedOrderIds.add(orderId);
            if (!paidOrderIds.has(orderId)) return Promise.resolve(); // fee line only: the order keeps its own payment reference
            return prisma.order.updateMany({
              // Once paid (salePriceSynced=true), never re-stamp overdueAt —
              // otherwise the cleared badge re-appears on the next sync.
              where: { id: orderId, locked: false, salePriceSynced: false },
              data: { groupReferenceId: p.name, ...(overdueAt ? { overdueAt } : {}) },
            });
          })
        );
        totalUpdated += amountByOrderId.size;
        if (p.status === 'Completed') (writesOk && stillUnmatched === 0 ? reconciledNow : notReconciled).push(payKey(p));
      } catch (e) {
        if (p.status === 'Completed') notReconciled.push(payKey(p));
        // Don't fail the whole sync if one payment is malformed, but log it
        // so we can spot patterns instead of silently dropping data.
        console.warn(`[cc/sync-payments] payment ${p.name} threw: ${errCause(e)}`);
      }
    }

    // A detail fetch that failed or had no listings never reached the push above: it stays unreconciled, so it is fetched again.
    const settled = new Set([...reconciledNow, ...notReconciled]);
    for (const p of plan.fetch) if (p.status === 'Completed' && !settled.has(payKey(p))) notReconciled.push(payKey(p));
    if (uid !== null) {
      // Read the list again: a card edited while this run was going cleared it, and that must not be undone.
      const value = JSON.stringify(nextReconciled(parseReconciled((await getSetting(uid, RECONCILED_KEY))?.value), reconciledNow, notReconciled));
      await prisma.setting.upsert({
        where: { userId_key: { userId: uid, key: RECONCILED_KEY } },
        update: { value },
        create: { userId: uid, key: RECONCILED_KEY, value },
      }).catch(() => { /* non-fatal: the next run fetches them again */ });
    }
    console.log(`[cc/sync-payments] payments: ${allPayments.length} listed, ${plan.fetch.length} fetched, ${plan.skipped.length} skipped, ${matchedTotal} listings matched, ${unmatchedTotal} unmatched${full ? ' (full pass)' : ''}`);

    // Rollup pass over EVERY unlocked order with CC card data — not just
    // orders touched by payments seen this run. Paid state lives on the
    // cards (ccPaymentStatus/ccPaymentDueAt), so this flips orders whose
    // payments dropped off CC's lists, whose fetches failed this run, or
    // whose Waiting payments crossed their scheduled date since the last
    // stamp. Two sums per order:
    //   - salePrice = sum of ALL ccPurchasePrice (expected total,
    //     including scheduled payments that haven't posted yet).
    //   - bgPaidAmount = sum of ccPurchasePrice for cards whose payment
    //     is Sent/Completed, OR Waiting with a scheduled date that has
    //     already passed (CC rarely flips statuses on time). A Waiting
    //     payment with a FUTURE date stays unpaid — counting those
    //     produced the "Partial $40 of $80" false positive from the
    //     P1056-20260709 case.
    // Skips locked orders. One groupBy per bucket keeps this O(2) round
    // trips instead of O(N).
    const rollupNow = new Date();
    const [sumsAll, sumsPaid, waitingFuture] = await Promise.all([
      prisma.giftCard.groupBy({
        by: ['orderId'],
        where: { order: { userId: uid, locked: false } },
        _sum: { ccPurchasePrice: true },
        _count: { _all: true },
      }),
      prisma.giftCard.groupBy({
        by: ['orderId'],
        where: {
          order: { userId: uid, locked: false },
          OR: [
            { ccPaymentStatus: { in: ['Sent', 'Completed'] } },
            { ccPaymentStatus: 'Waiting', ccPaymentDueAt: { lte: rollupNow } },
          ],
        },
        _sum: { ccPurchasePrice: true },
        _count: { _all: true },
      }),
      // Unpaid cards on a scheduled payment: an order paid in batches is due on its next batch, not the paid one's past date.
      prisma.giftCard.groupBy({
        by: ['orderId'],
        where: { order: { userId: uid, locked: false }, ccPaymentStatus: 'Waiting', ccPaymentDueAt: { gt: rollupNow } },
        _min: { ccPaymentDueAt: true },
        _count: { _all: true },
      }),
    ]);
    const waitingByOrderId = new Map(waitingFuture.map(r => [r.orderId, { count: r._count._all, earliest: r._min.ccPaymentDueAt }]));
    const paidByOrderId = new Map<number, { sum: number; count: number }>();
    for (const row of sumsPaid) paidByOrderId.set(row.orderId, { sum: row._sum.ccPurchasePrice ?? 0, count: row._count._all });
    await Promise.all(sumsAll.map(async row => {
      const totalExpected = row._sum.ccPurchasePrice ?? 0;
      const paid = paidByOrderId.get(row.orderId) ?? { sum: 0, count: 0 };
      const roundedExpected = Math.round(totalExpected * 100) / 100;
      const roundedPaid = Math.round(paid.sum * 100) / 100;
      if (roundedExpected <= 0 && roundedPaid <= 0) return;
      // Fully paid = every card on the order has a posted (Sent/Completed)
      // payment and the paid sum covers the expected total. This is what
      // actually flips the order badge to "Paid" — without salePriceSynced
      // the order sits on Pending/Overdue forever even though bgPaidAmount
      // is complete (the exact bug with P1056-20260703/-20260706).
      const fullyPaid = paid.count === row._count._all &&
        paid.count > 0 &&
        roundedPaid >= roundedExpected - 0.01;
      const nextDue = nextDueAt(row._count._all, paid.count, waitingByOrderId.get(row.orderId), fullyPaid);
      const { count } = await prisma.order.updateMany({
        where: { id: row.orderId, locked: false },
        data: {
          ...(roundedExpected > 0 ? { salePrice: roundedExpected } : {}),
          bgPaidAmount: roundedPaid,
          ...(fullyPaid ? { salePriceSynced: true, overdueAt: null } : {}),
          ...(nextDue ? { overdueAt: nextDue } : {}),
        },
      });
      console.log(`[cc/sync-payments] rollup order ${row.orderId}: salePrice=$${roundedExpected} bgPaidAmount=$${roundedPaid} fullyPaid=${fullyPaid} (count=${count})`);
    }));

    return Response.json({ updated: totalUpdated, touched: touchedOrderIds.size });
  } catch (e) {
    const { logApiError } = await import('@/lib/apiErrorLog');
    const { getSessionUserId } = await import('@/lib/auth');
    const uid = await getSessionUserId().catch(() => null);
    const detail = errCause(e);
    void logApiError({
      userId: uid ?? null, group: 'CC', endpoint: '/api/cardcenter/sync-payments',
      method: 'POST', status: 500, body: detail.slice(0, 1500),
      context: 'sync-payments threw',
    });
    return Response.json({ error: detail }, { status: 500 });
  }
}
