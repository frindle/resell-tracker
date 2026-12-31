import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { isBgSessionExpired } from '@/lib/bgAuthTokens';
import { storeBgPaymentRaw, syncBgClaims } from '@/lib/bgClaimsRun';
import { acceptedOrderIds } from '@/lib/bgDisputes';
import { loadDisputes, syncBgDisputes } from '@/lib/bgDisputesRun';
import { getAllReceipts, getAllOrders, getPayments, getActivities, getClaims, getDisputes } from '@/lib/buyinggroup';
import { ledgerFromFeed, heldReceiptKeys, openPaymentIds, bgRefKey, orderCentsOfReceipts, paymentBonusCents, requestedByOrder, withLedgerPaid, type PaymentLedger } from '@/lib/bgPaymentLedger';
import { syncBgReturns } from '@/lib/bgReturnsRun';
import { submitBgTicketLabels } from '@/lib/bgTicketLabelRun';
import { logApiError } from '@/lib/apiErrorLog';
import { isOrderFullyCredited } from '@/lib/bgCredited';
import { finalShortPay } from '@/lib/bgShortPaid';
import { orderOverLink, committedValue, overLinkPaidPayout } from '@/lib/commitmentUnits';
import { loadCommitmentUnits } from '@/lib/commitmentUnitsDb';
import { attributeReceipts, isCardCenterBuyer } from '@/lib/bgReceiptAttribution';
import { acceptedDisputePayout, bgReceiptExpectedPayout } from '@/lib/groupPayoutOwnership';
import { parseUserEditedFields } from '@/lib/orderFieldSync';
import { recordGroupPayment, recordGroupPaymentTotal, commonBuyerId, dayOf } from '@/lib/groupPayments';
import { allTrackingsKnown } from '@/lib/bigskyTrackingFlag';
import { createSharedFlight } from '@/lib/singleFlight';

function normalize(n: string | null | undefined): string {
  return (n ?? '').replace(/\D/g, '');
}

// One run at a time (6 h timer, receipt-email trigger, manual route): a caller arriving mid-run shares that run's result.
const sharedRun = createSharedFlight<'bg'>();
export const runBgReceiptSync = (force = false) => sharedRun('bg', () => runBgReceiptSyncBody(force));

async function runBgReceiptSyncBody(force = false): Promise<{ updated: number; reset: number; failed: number; synced: number; failedUserIds: number[]; expiredUserIds: number[] }> {
  let totalUpdated = 0;
  // Users whose sync finished, and the ones whose threw (so a caller can tell one broken login from a broken run).
  let synced = 0;
  const failedUserIds: number[] = [];
  // Users whose session is expired and waiting for a browser login (lib/bgAuth.ts): not a failed run — the sync would
  // only hit the same wall every time — so these are kept apart from `failed`, so one expired login cannot make the
  // run look failed and eventually delete the receipt emails (lib/bgReceiptEmail.ts receiptSyncOutcome).
  const expiredUserIds: number[] = [];
  // Users (or the whole run) whose sync threw: a caller that must not act on a half-done sync checks this.
  let failed = 0;
  const totalReset = 0;
  try {
    // Find all users with BuyingGroup configured
    const users = await prisma.user.findMany({ select: { id: true } });

    for (const user of users) {
      const configured = await isBgConfigured(user.id);
      if (!configured) continue;

      try {
        const token = await getBgAccessToken(user.id);

        const syncStartSetting = await getSetting(user.id, 'bg_sync_start_date');
        const syncStartDate = syncStartSetting?.value ? new Date(syncStartSetting.value) : null;

        const [payments, fetchedReceipts] = await Promise.all([
          getPayments(token),
          getAllReceipts(token) as Promise<unknown[]>,
        ]);

        // The activity feed gives the exact payment -> receipts mapping. A failure never fails the sync: the old heuristic below runs.
        let ledger: PaymentLedger | null = null;
        try {
          const feed = ledgerFromFeed(await getActivities(token), payments);
          ledger = feed.ledger;
          if (ledger) {
            console.log(`[bg/payment-ledger] user ${user.id}: ${feed.credits} receipt credits, ${ledger.byPayment.size}/${feed.live} payments assigned, unassigned payments=${JSON.stringify(ledger.unassignedPayments.map(u => ({ id: u.id, cents: u.cents })))}, unassigned receipts=${ledger.unassignedReceipts.length}`);
          } else {
            console.warn(`[bg/payment-ledger] user ${user.id}: no usable activity (${feed.credits} receipt credits, ${feed.readable}/${feed.live} payments readable); using the heuristic`);
          }
        } catch (e) {
          console.warn(`[bg/payment-ledger] user ${user.id}: activities failed, using the heuristic:`, String(e).slice(0, 160));
        }
        const bgMarksPaid = fetchedReceipts.some(r => (r as Record<string, unknown>).paid !== undefined);
        const allReceipts = ledger ? withLedgerPaid(fetchedReceipts, ledger, openPaymentIds(payments)) : fetchedReceipts;

        // Use payments API to determine which receipts are truly paid out.
        // REQUESTED payments haven't been sent yet — sum their amounts to get
        // the "pending payout" total, then mark the newest receipts up to that
        // amount as creditedOnly (confirmed but not yet disbursed).
        const requestedCents = payments
          .filter(p => p.status === 'REQUESTED')
          .reduce((sum, p) => sum + Math.round(parseFloat(p.amount || '0') * 100), 0);

        // Diagnostic: payment status breakdown. If a status other than PAID/
        // REQUESTED shows up here (e.g. PROCESSING/IN_TRANSIT), the
        // requestedCents filter is missing it and receipts will read as Paid
        // before the money lands. See which statuses BG is actually returning.
        const statusCounts: Record<string, number> = {};
        for (const p of payments) statusCounts[p.status ?? '?'] = (statusCounts[p.status ?? '?'] ?? 0) + 1;
        console.log(`[bg/payment-reconcile] user ${user.id}: ${payments.length} payments, statuses=${JSON.stringify(statusCounts)}, requestedCents=${requestedCents}`);

        let accumulatedCents = 0;
        const creditedOnly = new Set<string>();
        const creditedDbg: Array<{ rid: string; order: string; cents: number }> = [];
        if (ledger) {
          // Held = covered by a REQUESTED payment (not yet sent), plus credits after the last request (unrequested). SENT counts as paid: BG shows it Paid and the bank deposit lands.
          const open = openPaymentIds(payments);
          for (const r of heldReceiptKeys(ledger, open)) creditedOnly.add(r);
          // attributeReceipts compares BG's own receipt_id strings: add each held receipt's id as the receipts list spells it.
          const heldKeys = new Set(creditedOnly);
          for (const r of allReceipts) {
            const rid = String((r as Record<string, unknown>).receipt_id ?? '');
            if (heldKeys.has(bgRefKey(rid))) creditedOnly.add(rid);
          }
          console.log(`[bg/payment-reconcile] user ${user.id}: ledger holds ${heldKeys.size} receipts as creditedOnly`);
        } else {
          const paidSorted = allReceipts
            .filter((r) => (r as Record<string, unknown>).paid === true)
            .sort((a, b) => {
              const aDate = new Date(String((a as Record<string, unknown>).modified_dt ?? (a as Record<string, unknown>).created_dt ?? 0)).getTime();
              const bDate = new Date(String((b as Record<string, unknown>).modified_dt ?? (b as Record<string, unknown>).created_dt ?? 0)).getTime();
              return bDate - aDate;
            });
          for (const r of paidSorted) {
            if (accumulatedCents >= requestedCents) break;
            const rr = r as Record<string, unknown>;
            const rid = String(rr.receipt_id ?? '');
            const amt = parseFloat(String(rr.total_paid ?? rr.total ?? 0)) || 0;
            const amtCents = Math.round(amt * 100);
            if (accumulatedCents + amtCents <= requestedCents + 1) {
              creditedOnly.add(rid);
              accumulatedCents += amtCents;
              creditedDbg.push({ rid, order: String(rr.order_number ?? ''), cents: amtCents });
            } else {
              break;
            }
          }
          // Diagnostic: which receipts the heuristic held back as "requested, not
          // yet disbursed". If an order shows Paid in the tracker but "processed"
          // on BG's portal, check whether its receipt appears here — if not, either
          // requestedCents undercounted (missing payments) or the newest-first
          // amount-matching picked the wrong receipts.
          console.log(`[bg/payment-reconcile] user ${user.id}: held ${creditedOnly.size} receipts as creditedOnly (accumulated ${accumulatedCents}/${requestedCents} cents): ${JSON.stringify(creditedDbg)}`);
        }

        // Fetch BG orders (includes processing/shipped not yet in receipts) to sync tracking numbers back
        // Fetch BG orders to get set of tracking numbers already submitted to BG
        const bgSubmittedTrackings = new Set<string>();
        for (const raw of (await getAllOrders(token)) as unknown[]) {
          const o = raw as Record<string, unknown>;
          const nestedTracking = o.tracking as Record<string, unknown> | null | undefined;
          const tid = normalize(String(nestedTracking?.tracking_id ?? o.tracking_id ?? ''));
          if (tid) bgSubmittedTrackings.add(tid);
        }

        const orders = await prisma.order.findMany({
          where: { userId: user.id },
          select: { id: true, orderNumber: true, salePrice: true, salePriceSynced: true, bgExpectedPayout: true, bgPaidAmount: true, bgPaidAt: true, bgPayoutDay: true, bgShortPaid: true, trackingNumbers: true, trackingSubmittedToBg: true, overdueAt: true, lost: true, bgCredited: true, buyerMismatch: true, locked: true, userEditedFields: true, buyer: { select: { name: true } } },
        });
        // Orders whose expectation comes from a BG commitment link (recalcSalePrice).
        const commitmentLinked = new Set(
          (await prisma.orderCommitmentLink.findMany({ where: { orderId: { in: orders.map(o => o.id) } }, select: { orderId: true }, distinct: ['orderId'] })).map(l => l.orderId),
        );

        const commitUnits = await loadCommitmentUnits(orders.map(o => o.id));

        // Mark orders as submitted to BG if their tracking number is in BG orders list
        for (const order of orders) {
          if (order.trackingSubmittedToBg) continue;
          if (!order.trackingNumbers) continue;
          const submitted = allTrackingsKnown(order.trackingNumbers, bgSubmittedTrackings); // every number: one package BG has must not stand for the others
          if (submitted) {
            await prisma.order.update({ where: { id: order.id }, data: { trackingSubmittedToBg: true } });
            order.trackingSubmittedToBg = true;
          }
        }

        const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
        let updated = 0;

        const { paidAmountByOrder, paidAtByOrder, payoutDayByOrder, inBalanceAmountByOrder, creditedTrackingsByOrder, bgMatchedOrderIds, receiptOverdueIds } = attributeReceipts(orders, allReceipts, { creditedOnly, syncStartDate, cutoff });

        // Keep each PAID payment BG listed (id, amount, day) for the Books bank matcher. With the ledger a payment carries its orders: each
        // receipt it covers is attributed to a tracker order (the same attribution as above), the cents per order being the receipt's
        // activity amount (its total plus the 5 cent tracking reward). A payment with a receipt that maps to no tracker order, or none
        // known, is kept as a total only. The buyer is the one most of the orders belong to. A failure never fails the sync.
        const ledgerPayoutDay = new Map<number, string>(); // order id -> earliest day a ledger-assigned PAID payment paid one of its receipts
        try {
          const paidIds = [...paidAmountByOrder.keys()];
          const buyerRows = paidIds.length ? await prisma.order.findMany({ where: { id: { in: paidIds }, userId: user.id }, select: { buyerId: true } }) : [];
          const payBuyer = commonBuyerId(buyerRows.map(b => b.buyerId));
          const receiptByKey = new Map<string, unknown>(allReceipts.map(r => [bgRefKey((r as Record<string, unknown>).receipt_id), r]));
          if (ledger) await upsertSetting(user.id, 'bg_requested', JSON.stringify(requestedByOrder(payments, ledger, receiptByKey, orders)));
          for (const p of payments) {
            if (String(p.status ?? '').toUpperCase() !== 'PAID') continue;
            const ref = String(p.payment_id ?? p.key ?? '');
            const day = dayOf(p.paid_dt) ?? dayOf(p.processed_dt);
            const amount = parseFloat(p.amount || '0');
            const creditCents = ledger?.creditsByPayment.get(ref) ?? new Map<string, number>();
            const rids = ledger?.byPayment.get(ref);
            const bonus = rids ? paymentBonusCents(rids, receiptByKey, creditCents) || null : null;
            const byOrder = rids ? orderCentsOfReceipts(rids, receiptByKey, creditCents, orders) : null;
            if (byOrder && day) {
              await recordGroupPayment(user.id, 'bg', ref, amount, day, new Map([...byOrder].map(([id, c]) => [id, c / 100])), bonus);
              for (const id of byOrder.keys()) { const prev = ledgerPayoutDay.get(id); if (!prev || day < prev) ledgerPayoutDay.set(id, day); }
            } else {
              const unmapped = rids ? rids.filter(r => !orderCentsOfReceipts([r], receiptByKey, creditCents, orders)) : [];
              if (rids) console.log(`[bg/payment-ledger] user ${user.id}: payment ${ref} kept as a total: some of its receipts map to no tracker order (unmapped receipts: ${JSON.stringify(unmapped)})`);
              await recordGroupPaymentTotal(user.id, 'bg', ref, amount, day, payBuyer, bonus);
            }
          }
        } catch (e) {
          console.warn(`[BG sync] user ${user.id}: storing payments failed:`, String(e).slice(0, 160));
        }

        // Claim payments: keep each payment's type and raw fields, then link claims to orders (lib/bgClaims.ts). Its own try: a claim
        // problem never fails the sync, and nothing here touches bgPaidAmount.
        try {
          await storeBgPaymentRaw(user.id, payments);
          const receiptOrderIds = new Map<string, number>();
          const payText = payments.map(p => JSON.stringify(p)).join(' ');
          for (const r of allReceipts as Record<string, unknown>[]) {
            const rid = String(r.receipt_id ?? '');
            if (rid.toUpperCase().replace(/[^A-Z0-9]/g, '').length < 8 || !payText.includes(rid)) continue; // short ids never auto-link (lib/bgClaims.ts RECEIPT_MIN)
            const hit = [...attributeReceipts(orders, [r], { creditedOnly: new Set(), syncStartDate: null, cutoff: new Date(0) }).bgMatchedOrderIds];
            if (hit.length === 1) receiptOrderIds.set(rid, hit[0]);
          }
          const unassignedIds = new Set((ledger?.unassignedPayments ?? []).map(u => u.id));
          const c = await syncBgClaims(user.id, payments, unassignedIds, receiptOrderIds,
            (claimId) => getClaims(token, claimId));
          if (c.matched || c.suggested || c.unmatched) console.log(`[bg/claims] user ${user.id}: ${c.matched} matched, ${c.suggested} suggested, ${c.unmatched} unmatched`);
        } catch (e) {
          console.warn('[BG sync] user %s: claim matching failed: %s', user.id, String(e).slice(0, 160));
        }

        // Price disputes, read only: shown on Money missing, and the user is told when one's status changes. Its own try, as above.
        try {
          await syncBgDisputes(user.id, await getDisputes(token), (receiptId) => {
            const r = (allReceipts as Record<string, unknown>[]).find(x => String(x.receipt_id ?? '') === receiptId);
            const hit = r ? [...attributeReceipts(orders, [r], { creditedOnly: new Set(), syncStartDate: null, cutoff: new Date(0) }).bgMatchedOrderIds] : [];
            return hit.length === 1 ? hit[0] : null;
          });
        } catch (e) {
          console.warn('[BG sync] user %s: reading disputes failed: %s', user.id, String(e).slice(0, 900));
        }

        // What BG lists for the orders it accepted a price dispute on: the receipt total, not what was paid out so far.
        const disputedIds = acceptedOrderIds(await loadDisputes(user.id));
        const listedByOrder = disputedIds.size
          ? attributeReceipts(orders, allReceipts.map(r => ({ ...(r as Record<string, unknown>), total_paid: undefined })), { creditedOnly, syncStartDate, cutoff }).inBalanceAmountByOrder
          : new Map<number, number>();

        // Now update orders based on accumulated paid amounts
        for (const order of orders) {
          if (order.lost) continue;
          // inBalance covers paid + verified (ACH pending) — used for bgPaidAmount/mismatch
          const inBalanceAmount = inBalanceAmountByOrder.get(order.id) ?? null;
          // Without BG's own paid mark the amount comes from the payments the ledger could solve: never below what is already stored.
          const paidNow = paidAmountByOrder.get(order.id) ?? null;
          const trulyPaidAmount = paidNow != null && !bgMarksPaid ? Math.max(paidNow, order.bgPaidAmount ?? 0) : paidNow;
          const updateData: Record<string, unknown> = {};
          const buyerName = (order.buyer as { name?: string } | null)?.name ?? '';
          const isBfmrBuyer = /bfmr/i.test(buyerName);

          // No commitment link -> BG's credited receipt total is the expectation
          // (replaces a stale BFMR reservation figure, order 952).
          if (!isBfmrBuyer) {
            const fullyCredited = order.bgCredited || (!!order.trackingNumbers && isOrderFullyCredited(
              [...new Set(order.trackingNumbers.split(',').map(s => normalize(s.trim())).filter(Boolean))],
              creditedTrackingsByOrder.get(order.id) ?? new Set<string>(),
            ));
            const adopted = bgReceiptExpectedPayout({
              bgExpectedPayout: order.bgExpectedPayout,
              locked: !!order.locked,
              userEditedExpected: parseUserEditedFields(order.userEditedFields).includes('bgExpectedPayout'),
              hasCommitmentLinks: commitmentLinked.has(order.id),
              fullyCredited,
              inBalanceAmount,
            });
            if (adopted !== undefined) {
              updateData.bgExpectedPayout = adopted;
              order.bgExpectedPayout = adopted;
            }
          }
          // Exactly one unit more linked than committed, every shipment credited, no hand-edited payout or sale price
          // (userEditedFields 'bgExpectedPayout' / 'salePrice'), and BG paid more than the committed units' value: the
          // extra unit was paid at BG's own price, so what BG paid is the payout. Fixes the order on the next sync.
          const edited = parseUserEditedFields(order.userEditedFields);
          const orderFullyCredited = !!order.bgCredited || (!!order.trackingNumbers && isOrderFullyCredited(
            [...new Set(order.trackingNumbers.split(',').map(s => normalize(s.trim())).filter(Boolean))],
            creditedTrackingsByOrder.get(order.id) ?? new Set<string>(),
          ));
          const overLinkPaid = isBfmrBuyer ? null : overLinkPaidPayout(
            orderOverLink(order.id, commitUnits.links, commitUnits.counts), trulyPaidAmount,
            committedValue(order.id, commitUnits.links, commitUnits.counts, commitUnits.unitPrice),
            { fullyCredited: orderFullyCredited, handEdited: edited.includes('bgExpectedPayout') || edited.includes('salePrice') },
          );
          if (overLinkPaid != null) {
            if (Math.abs((order.bgExpectedPayout ?? -1) - overLinkPaid) > 0.01) updateData.bgExpectedPayout = overLinkPaid;
            if (order.salePrice == null || Math.abs(order.salePrice - overLinkPaid) > 0.01) updateData.salePrice = overLinkPaid;
            order.bgExpectedPayout = overLinkPaid;
            order.salePrice = overLinkPaid;
          }
          // shortcut: an unlocked order linked to a commitment goes back to the commitment's price in recalcSalePrice until the next sync; teach it about disputes if that shows.
          const corrected = isBfmrBuyer || !disputedIds.has(order.id) ? null : acceptedDisputePayout({
            expected: order.bgExpectedPayout ?? order.salePrice, listed: listedByOrder.get(order.id) ?? null,
            handEdited: edited.includes('bgExpectedPayout') || edited.includes('salePrice'),
          });
          if (corrected != null) {
            updateData.bgExpectedPayout = corrected;
            updateData.salePrice = corrected;
            order.bgExpectedPayout = corrected;
            order.salePrice = corrected;
          }
          const expectedPayout = order.bgExpectedPayout ?? order.salePrice;
          const isFullyPaid = trulyPaidAmount != null && expectedPayout != null && trulyPaidAmount >= expectedPayout - 0.01;
          const isFullyInBalance = inBalanceAmount != null && expectedPayout != null && inBalanceAmount >= expectedPayout - 0.01;

          // Flag mismatch if BG has a receipt for a BFMR-assigned order (or vice versa)
          if (bgMatchedOrderIds.has(order.id)) {
            if (isBfmrBuyer && !order.buyerMismatch) updateData.buyerMismatch = true;
            if (!isBfmrBuyer && order.buyerMismatch) updateData.buyerMismatch = false;
          }

          // FMRB sync owns financial fields for BFMR orders — skip them here to avoid conflicts
          if (!isBfmrBuyer) {
            // bgPaidAmount must reflect money actually disbursed, not merely
            // credited-to-balance — see app/buyinggroup/page.tsx's isTrulyPaid().
            if (trulyPaidAmount != null && (force || Math.abs((order.bgPaidAmount ?? -1) - trulyPaidAmount) > 0.01)) {
              updateData.bgPaidAmount = trulyPaidAmount;
            }
            // BG-credited only when EVERY shipment of this order has an
            // in-balance receipt — one credited package on a multi-package
            // order is not enough (the 899 bug).
            if (!order.bgCredited && order.trackingNumbers) {
              const orderTrackings = [...new Set(
                order.trackingNumbers.split(',').map(s => normalize(s.trim())).filter(Boolean),
              )];
              if (isOrderFullyCredited(orderTrackings, creditedTrackingsByOrder.get(order.id) ?? new Set<string>())) {
                updateData.bgCredited = true;
              }
            }
            // Final short pay: finished and paid, but under expected. Cleared when it no longer holds.
            const short = finalShortPay({
              fullyCredited: order.bgCredited || updateData.bgCredited === true || (!!order.trackingNumbers && isOrderFullyCredited(
                [...new Set(order.trackingNumbers.split(',').map(s => normalize(s.trim())).filter(Boolean))],
                creditedTrackingsByOrder.get(order.id) ?? new Set<string>(),
              )),
              trulyPaid: trulyPaidAmount, inBalance: inBalanceAmount, expected: expectedPayout,
              // an over-linked commitment makes the expectation unreliable: not a short pay, see the over-link warning
              overLinked: orderOverLink(order.id, commitUnits.links, commitUnits.counts) != null,
            });
            if (short !== (order.bgShortPaid ?? null)) updateData.bgShortPaid = short;
            if (isFullyPaid && (force || !order.salePriceSynced)) {
              console.log(`[bg/payment-reconcile] user ${user.id}: marking order ${order.orderNumber} PAID (trulyPaid=${trulyPaidAmount?.toFixed(2)} >= expected=${expectedPayout?.toFixed(2)})`);
              updateData.salePriceSynced = true;
              updateData.locked = true;
              if (order.salePrice == null || force) updateData.salePrice = order.bgExpectedPayout ?? trulyPaidAmount;
            }
            if ((isFullyPaid || isFullyInBalance) && order.overdueAt) updateData.overdueAt = null;
            if (!isFullyInBalance && !order.salePriceSynced && receiptOverdueIds.has(order.id) && !order.overdueAt) updateData.overdueAt = new Date();
          }

          if (!Object.keys(updateData).length) continue;
          // Skip locked orders entirely — locking is the user's "freeze
          // this order" signal. We do still allow the update through
          // when the same call is the one *setting* locked=true (the
          // updateMany evaluates locked=false at the moment of write,
          // so the atomic transition to locked still goes through).
          const { count } = await prisma.order.updateMany({ where: { id: order.id, locked: false }, data: updateData });
          if (count > 0) { totalUpdated++; updated++; }
          else if (corrected != null || 'bgShortPaid' in updateData || 'bgPaidAmount' in updateData) {
            // A paid order is auto-locked, so a short pay found afterwards (BG's total_paid under the receipt total) would never
            // be written. What BG paid is derived from receipts, not a hand edit: these two fields go through on a locked order.
            const { bgShortPaid, bgPaidAmount } = updateData as { bgShortPaid?: number | null; bgPaidAmount?: number };
            const price = corrected != null ? { bgExpectedPayout: corrected, salePrice: corrected } : {}; // BG's own correction, made after the order was paid and locked
            await prisma.order.update({ where: { id: order.id }, data: { ...price, ...(bgShortPaid !== undefined ? { bgShortPaid } : {}), ...(bgPaidAmount !== undefined ? { bgPaidAmount } : {}) } });
          }
        }

        // The day BG credited each order, for the Books deposit matcher. Written even on locked orders (a paid order is
        // locked by the loop above) and never for BFMR-assigned ones; it is derived from receipts, not a user field.
        for (const order of orders) {
          const at = paidAtByOrder.get(order.id);
          if (!at || /bfmr/i.test((order.buyer as { name?: string } | null)?.name ?? '')) continue;
          if (order.bgPaidAt && order.bgPaidAt.getTime() === at.getTime()) continue;
          await prisma.order.update({ where: { id: order.id }, data: { bgPaidAt: at } });
        }

        // The day BG paid out each order's receipt (modified_dt), for matching its deposit. Set once, the first time a receipt is seen paid,
        // and never overwritten: modified_dt changes later.
        // The ledger knows the day each payment was paid, which is exact; it replaces the receipt-derived day.
        for (const order of orders) {
          const day = ledgerPayoutDay.get(order.id);
          if (!day || order.bgPayoutDay === day || /bfmr/i.test((order.buyer as { name?: string } | null)?.name ?? '')) continue;
          await prisma.order.update({ where: { id: order.id }, data: { bgPayoutDay: day } });
          order.bgPayoutDay = day;
        }
        for (const order of orders) {
          const day = payoutDayByOrder.get(order.id);
          if (!day || order.bgPayoutDay || /bfmr/i.test((order.buyer as { name?: string } | null)?.name ?? '')) continue;
          await prisma.order.updateMany({ where: { id: order.id, bgPayoutDay: null }, data: { bgPayoutDay: day } });
        }

        // Also flag orders with no BG receipt at all but old enough (skip BFMR — their sync owns overdueAt)
        const overdueOrders = orders.filter(o => {
          const bName = (o.buyer as { name?: string } | null)?.name ?? '';
          return o.salePrice == null && !o.salePriceSynced && !paidAmountByOrder.has(o.id) && !receiptOverdueIds.has(o.id) && !o.overdueAt && !/bfmr/i.test(bName) && !isCardCenterBuyer(bName);
        });
        if (overdueOrders.length > 0) {
          const fullOrders = await prisma.order.findMany({
            where: { id: { in: overdueOrders.map(o => o.id) }, platform: { in: ['Walmart', 'Amazon'] }, orderDate: { lt: cutoff } },
            select: { id: true },
          });
          for (const o of fullOrders) {
            await prisma.order.updateMany({ where: { id: o.id, locked: false }, data: { overdueAt: new Date() } });
          }
          if (fullOrders.length > 0) console.log(`[BG sync] user ${user.id}: flagged ${fullOrders.length} overdue orders`);
        }

        if (updated > 0) console.log(`[BG sync] user ${user.id}: updated ${updated} orders`);
        // Returns page tasks: its own try so a returns problem never fails the receipt sync.
        await syncBgReturns(user.id).catch(e => console.warn(`[BG sync] user ${user.id} returns sync failed:`, String(e).slice(0, 160)));
        // Return-label PDFs to the BG support ticket (BG_TICKET_LABEL_SUBMIT, off by default): its own try too.
        await submitBgTicketLabels(user.id, token).catch(e => console.warn(`[BG sync] user ${user.id} ticket label submit failed:`, String(e).slice(0, 160)));
        synced++;
      } catch (e) {
        // An expired session was logged to API errors once, when it was found (lib/bgAuth.ts); not every run. It is
        // not a failure — the login needs a human, and until then every run would stop here — so it does not count
        // toward `failed` and is logged at info, keeping it out of the error digest.
        if (isBgSessionExpired(e)) {
          expiredUserIds.push(user.id);
          console.log(`[BG sync] user ${user.id} skipped: session expired, awaiting a browser login`);
          continue;
        }
        failed++;
        failedUserIds.push(user.id);
        console.error(`[BG sync] user ${user.id} failed:`, e);
        void logApiError({
          userId: user.id,
          group: 'BG',
          endpoint: 'runBgReceiptSync',
          context: 'per-user sync failed',
          body: String(e).slice(0, 500),
        });
      }
    }
  } catch (e) {
    failed++;
    console.error('[BG sync] fatal:', e);
    void logApiError({
      userId: null,
      group: 'BG',
      endpoint: 'runBgReceiptSync',
      context: 'fatal sync error',
      body: String(e).slice(0, 500),
    });
  }
  return { updated: totalUpdated, reset: totalReset, failed, synced, failedUserIds, expiredUserIds };
}
