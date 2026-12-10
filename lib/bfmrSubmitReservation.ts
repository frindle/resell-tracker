import { prisma, getSetting } from '@/lib/db';
import { submitTrackingForReservation, reconcileReservationSubmission, BfmrNotSubmittedError, getWebTrackerRows, WEB_BACKFILL_FETCH } from '@/lib/bfmrWeb';
import { isAlreadyRecorded, submitAndReconcile } from '@/lib/bfmrSubmitFlow';
import { isRestWrites } from '@/lib/bfmrTransport';
import {
  RestNotSubmittedError, RestPartialAcceptError, findMissingRestId, makeRestFetch,
  submitReservationRest, reconcileReservationRest,
} from '@/lib/bfmrRestFlows';
import { applySubmittedTrackingToLinks } from '@/lib/bfmrAutoLink';
import { BFMR_STATUS_RANK, BFMR_TERMINAL_STATUSES } from '@/lib/bfmr';
import { recalcBfmrSalePrice } from '@/lib/bfmrSalePrice';
import { reservationSubmitBlock, reservationSubmitPreflight } from '@/lib/bfmrReservationHealth';
import { logApiError } from '@/lib/apiErrorLog';
import { createKeyedGuard } from '@/lib/singleFlight';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome, countSummary } from '@/lib/groupActionLabels';

// Per-reservation tracking submit. Two callers share this one implementation:
//   * 'manual': POST /api/bfmr/submit-reservation-tracking (the order-detail
//     review UI), which is a thin wrapper that maps the result to a Response;
//   * 'auto':   lib/bfmrAutoSubmit.ts, once the package matcher has decided
//     every package of an order is an exact fit.
// Both go through the same validate -> submit -> persist -> idempotency ->
// reconcile steps and get the same {status, body} answers.
//
// We validate, then forward to BFMR with one tracker row per input row.
// submitTrackingForReservation fetches BFMR's own numeric tracker-row IDs
// fresh, matched by this reservation's own my_tracker_id (NOT bfmrOrderId — a
// single order can be split across multiple reservations sharing one order_id,
// so order_id alone can't tell them apart; see lib/bfmrWeb.ts for the incident
// that found this).
//
// ACCEPT and VERIFY ARE DECOUPLED (order 111-3026367-4750648: BFMR accepted
// the POST and sent its confirmation email, but a blocking post-submit read-
// back against a lagging BFMR read API hung the route forever — the UI sat
// on "Submitting…" / "0 of 1 already submitted" while the local record was
// never written). The instant BFMR accepts (2xx) we persist the local
// BfmrSubmittedShipment record and return success; the verify read-back runs
// as a NON-BLOCKING reconciliation (bounded, hard-timeout fetches via
// reconcileReservationSubmission) whose only job is to flag a mismatch in
// the log later. It can never hang the caller or revert a recorded submission.
// And once rows are recorded locally, repeating them is an idempotent no-op
// — we answer "already submitted" WITHOUT re-POSTing to BFMR (the exact
// double-upload risk the old hang created).
//
// Allocation rule (partial submits ALLOWED): sum(rows.qty) must be ≥1
// and ≤ the reservation's remaining qty (qty minus what BfmrSubmittedShipment
// already records).

export type SubmitSource = 'manual' | 'auto';
export type SubmitResult = { status: number; body: Record<string, unknown> };
export type SubmitRowInput = { qty?: unknown; trackingNumber?: unknown };

const ENDPOINT = '/api/bfmr/submit-reservation-tracking';

// One submit per reservation at a time, shared by the manual route and the
// auto path: a double click, or auto firing during a manual submit, would
// otherwise pass the idempotency check twice before either recorded and POST
// the same tracking to BFMR twice.
const submitGuard = createKeyedGuard<number>();

export function submitReservationTracking(
  userId: number,
  reservationIdIn: unknown,
  rowsIn: readonly SubmitRowInput[],
  source: SubmitSource,
): Promise<SubmitResult> {
  if (!Number.isInteger(reservationIdIn) || !reservationIdIn) {
    return submitReservationTrackingOnce(userId, reservationIdIn, rowsIn, source);
  }
  return submitGuard(
    reservationIdIn as number,
    () => submitReservationTrackingOnce(userId, reservationIdIn, rowsIn, source),
    () => ({ status: 409, body: { error: 'a tracking submit for this reservation is already in progress' } }),
  );
}

async function submitReservationTrackingOnce(
  userId: number,
  reservationIdIn: unknown,
  rowsIn: readonly SubmitRowInput[],
  source: SubmitSource,
): Promise<SubmitResult> {
  const fail = (status: number, error: string): SubmitResult => ({ status, body: { error } });
  try {
    const reservationId = reservationIdIn as number;
    const rows = rowsIn.map(r => ({
      qty: Number(r.qty),
      trackingNumber: String(r.trackingNumber ?? '').trim(),
    }));

    if (!reservationId || !Number.isInteger(reservationId)) {
      return fail(400, 'reservationId required');
    }
    if (rows.length === 0) {
      return fail(400, 'at least one row required');
    }
    for (const r of rows) {
      if (!Number.isInteger(r.qty) || r.qty < 1) {
        return fail(400, 'every row must have qty ≥ 1');
      }
      if (!r.trackingNumber || r.trackingNumber.length < 8) {
        return fail(400, 'every row must have a tracking number');
      }
    }

    const reservation = await prisma.bfmrReservation.findFirst({
      where: { id: reservationId, userId },
      include: { submittedShipments: true },
    });
    if (!reservation) return fail(404, 'reservation not found');

    // Cancelled on BFMR / no longer held: BFMR has nothing to attach tracking to.
    const preflight = reservationSubmitPreflight(reservation);
    if (preflight) {
      if (!reservation.bfmrOrderId && !reservationSubmitBlock(reservation.status)) {
        void logApiError({
          userId, group: 'BFMR', endpoint: ENDPOINT, method: 'POST', status: 409,
          context: `reservation ${reservationId} has no bfmrOrderId — cannot submit tracking`,
        });
      }
      return fail(preflight.status, preflight.error);
    }
    if (!reservation.bfmrOrderId) return fail(409, 'reservation has no order number yet'); // narrowing only; preflight covers it
    // Write transport: unset/anything-but-'rest' keeps the legacy web path.
    const restOn = isRestWrites((await getSetting(userId, 'bfmr_write_transport'))?.value);
    if (restOn) {
      const missing = findMissingRestId(reservation);
      if (missing) {
        void logApiError({
          userId, group: 'BFMR', endpoint: ENDPOINT, method: 'POST', status: 409,
          context: `reservation ${reservationId} has no ${missing} — cannot submit tracking`,
        });
        return fail(409, missing === 'bfmrOrderId'
          ? 'reservation has no order number yet — link it to an order (or sync from BFMR) first.'
          : missing === 'reserveId'
            ? 'reservation has no reserveId — sync reservations from BFMR first.'
            : 'reservation has no purchaseId — push the order number first.');
      }
    }
    if (!restOn && reservation.myTrackerId == null) {
      void logApiError({
        userId, group: 'BFMR', endpoint: ENDPOINT, method: 'POST', status: 409,
        context: `reservation ${reservationId} has no myTrackerId — cannot submit tracking`,
      });
      return fail(409, 'reservation has no BFMR tracker id yet — sync reservations from BFMR first (needed to target the right tracker row when the order is split across reservations).');
    }

    const alreadySubmittedQty = reservation.submittedShipments.reduce((s, r) => s + r.qty, 0);
    const remainingQty = reservation.qty - alreadySubmittedQty;
    const totalQty = rows.reduce((s, r) => s + r.qty, 0);
    if (totalQty > remainingQty) {
      return fail(400, `total qty ${totalQty} exceeds remaining qty ${remainingQty} (${alreadySubmittedQty} of ${reservation.qty} already submitted)`);
    }

    const emailRow = restOn ? null : await getSetting(userId, 'bfmr_email');
    const passwordRow = restOn ? null : await getSetting(userId, 'bfmr_password');
    if (!restOn && (!emailRow?.value || !passwordRow?.value)) {
      return fail(400, 'BFMR credentials not configured');
    }
    const webEmail = emailRow?.value ?? '';
    const webPassword = passwordRow?.value ?? '';
    let restCreds: { apiKey: string; apiSecret: string } | null = null;
    if (restOn) {
      const [k, s] = await Promise.all([getSetting(userId, 'bfmr_api_key'), getSetting(userId, 'bfmr_api_secret')]);
      if (!k?.value || !s?.value) {
        return fail(400, 'BFMR API key/secret not configured');
      }
      restCreds = { apiKey: k.value, apiSecret: s.value };
    }

    // Idempotency guard (the double-upload risk the old hang created): once
    // these rows are recorded locally, a repeat of them is a NO-OP — answer
    // "already submitted" WITHOUT re-POSTing to BFMR. The UI's own button
    // gate (remainingQty) already hides this case; this is the server-side
    // backstop for retries that race it or bypass it.
    if (isAlreadyRecorded(reservation.submittedShipments, rows)) {
      return { status: 200, body: { alreadySubmitted: true, submitted: 0, totalQty } };
    }

    const tag = source === 'auto' ? 'bfmr/auto-submit' : 'bfmr/submit-reservation-tracking';
    const bfmrOrderId = reservation.bfmrOrderId; // non-null: checked above
    // Web path: the guard above guarantees non-null. REST path never reads it.
    let effectiveMyTrackerId: number = reservation.myTrackerId ?? -1;
    const resRef = {
      reserveId: reservation.reserveId, purchaseId: reservation.purchaseId, bfmrOrderId: reservation.bfmrOrderId,
    };
    let linkActions: Awaited<ReturnType<typeof applySubmittedTrackingToLinks>> = [];

    // One group_action row per order linked to this reservation (one row with no order when none is linked yet).
    const recordSubmit = async (result: 'ok' | 'error' | 'skipped', summary: string, error?: unknown) => {
      let orderIds: (number | null)[] = [null];
      try {
        const linked = await prisma.orderBfmrLink.findMany({ where: { reservationId }, select: { orderId: true } });
        if (linked.length) orderIds = [...new Set(linked.map(l => l.orderId))];
      } catch { /* the row is still worth writing without an order id */ }
      const status = error === undefined ? null : groupActionOutcome(error).status ?? null;
      for (const orderId of orderIds) {
        await recordGroupAction({
          userId, group: 'BFMR', action: 'submit_tracking', orderId, reservationId, source,
          result, status, summary,
          detail: { trackingNumbers: rows.map(r => r.trackingNumber), quantities: rows.map(r => r.qty), transport: restOn ? 'rest' : 'web' },
        });
      }
    };

    try {
      // ACCEPT → RECORD → (detached) RECONCILE. The response returns the
      // moment BFMR accepts the POST and the local record is persisted — it
      // never waits on the verify read-back, so a lagging/hanging BFMR read
      // API can no longer leave the UI stuck on "Submitting…" (order
      // 111-3026367-4750648: BFMR sent its confirmation email while our
      // button spun forever). A verify mismatch is flagged in the log, never
      // used to revert a recorded submission.
      await submitAndReconcile({
        postToBfmr: async () => {
          if (restOn && restCreds) {
            await submitReservationRest(makeRestFetch(30_000), restCreds, resRef, rows);
            return;
          }
          try {
            await submitTrackingForReservation(
              webEmail,
              webPassword,
              bfmrOrderId,
              effectiveMyTrackerId,
              rows,
              userId,
            );
          } catch (e) {
            // Handle the specific 409 error case where BFMR tracker row not
            // found: a stale myTrackerId — re-sync reservations and retry once.
            if (!(e instanceof Error && e.message.includes('No BFMR tracker row found for my_tracker_id'))) throw e;
            try {
              const trackerRows = await getWebTrackerRows(webEmail, webPassword, userId, WEB_BACKFILL_FETCH);

              // Find the correct myTrackerId from fresh data for this reservation's order_id.
              // Only when exactly ONE tracker row carries that order_id: a split order has
              // several rows sharing it, and taking the first would send this tracking to a
              // sibling reservation's row (and save that wrong id). Several rows -> no retry,
              // the original error surfaces and the submit is done by hand after a sync.
              let newMyTrackerId: number | null = null;
              if (bfmrOrderId) {
                const sameOrder = trackerRows.filter(row => row.order_id === bfmrOrderId);
                if (sameOrder.length === 1) {
                  newMyTrackerId = sameOrder[0].my_tracker_id;
                }
              }

              // If we found a valid myTrackerId, update the reservation and retry.
              // Recording happens ONCE in recordSubmission below, whichever path landed.
              if (newMyTrackerId !== null && newMyTrackerId !== reservation.myTrackerId) {
                effectiveMyTrackerId = newMyTrackerId;
                await prisma.bfmrReservation.update({
                  where: { id: reservationId },
                  data: { myTrackerId: newMyTrackerId }
                });

                // Retry submission with updated tracker ID
                await submitTrackingForReservation(
                  webEmail,
                  webPassword,
                  bfmrOrderId,
                  newMyTrackerId,
                  rows,
                  userId,
                );
              } else {
                throw e; // no valid fresh ID — surface the original error
              }
            } catch (retryError) {
              // If the retry fails or we can't find a valid tracker ID, fall through to original error
              console.warn('[%s] Retry failed after stale myTrackerId for reservation %s:', tag, reservationId, retryError);
              throw e;
            }
          }
        },

        recordSubmission: async () => {
          // Record what shipped so the next submit's "remaining qty" reflects it —
          // BFMR's own GET response shape for already-submitted rows isn't
          // captured yet, so this is tracked locally instead. Runs ONLY after
          // accept; its completion is what flips the UI to "1 of 1 submitted".
          await prisma.bfmrSubmittedShipment.createMany({
            data: rows.map(r => ({
              reservationId,
              qty: r.qty,
              trackingNumber: r.trackingNumber,
            })),
          });

          // Full local submission = shipped. The reservation's STATUS BADGE reads
          // reservation.status, which only the sync route writes (and it derives
          // 'shipped' from BFMR's own tracking_number) — so a fully-submitted line
          // whose BFMR tracking landed on a sibling row stayed 'purchased' forever
          // and dragged order.bfmrStatus down with it. Promote it here, guarded by
          // rank: never overwrite a status that already ranks >= shipped (a later
          // sync reporting processed/paid still wins), and never touch terminal
          // statuses (cancelled/returned/etc. are authoritative). Non-fatal — the
          // submit itself has already succeeded at this point, so bookkeeping must
          // not report the whole operation as failed and invite a duplicate re-submit.
          if (alreadySubmittedQty + totalQty >= reservation.qty) {
            const currentRank = BFMR_STATUS_RANK[reservation.status] ?? 0;
            const isTerminal = BFMR_TERMINAL_STATUSES.has(reservation.status.toLowerCase().trim());
            if (!isTerminal && currentRank < (BFMR_STATUS_RANK['shipped'] ?? 0)) {
              try {
                await prisma.bfmrReservation.update({
                  where: { id: reservationId },
                  data: {
                    status: 'shipped',
                    trackingNumber: reservation.trackingNumber ?? rows[rows.length - 1].trackingNumber,
                  },
                });
              } catch (e) {
                console.warn('[%s] failed to mark reservation %s shipped after full submission:', tag, reservationId, e);
              }
            }
          }

          // This submit is the only place that authoritatively knows "these N
          // units + this tracking + this reservation", so it also drives the
          // OrderBfmrLink instead of leaving the link's tracking to a
          // quantity-unaware dropdown in BfmrReservationLinker. Conservative by
          // design — it assigns or splits only when there's exactly one candidate
          // link, and otherwise leaves the links untouched and logs why (see
          // applySubmittedTrackingToLinks).
          //
          // Deliberately after the BFMR push and the shipment rows, and not fatal:
          // the submit itself has already succeeded at this point, so a link
          // bookkeeping failure must not report the whole operation as failed and
          // invite a duplicate re-submit.
          try {
            linkActions = await applySubmittedTrackingToLinks(reservationId, rows);
          } catch (e) {
            console.warn('[%s] link reconciliation failed for reservation %s:', tag, reservationId, e);
          }

          // Roll the linked order(s) up from local statuses. recalcBfmrSalePrice
          // now also promotes order.bfmrStatus to 'shipped' when every sold link's
          // reservation ranks >= shipped — but applySubmittedTrackingToLinks only
          // recalcs orders it actually touched, so a submit that left every link
          // untouched (ambiguous candidates, no links yet) would never promote the
          // order. Recalc is idempotent; safe to run even for already-touched ones.
          const linkedOrders = await prisma.orderBfmrLink.findMany({
            where: { reservationId },
            select: { orderId: true },
          });
          for (const oid of new Set(linkedOrders.map(l => l.orderId))) {
            try {
              await recalcBfmrSalePrice(oid);
            } catch (e) {
              console.warn('[%s] order rollup failed for reservation %s order %s:', tag, reservationId, oid, e);
            }
          }
        },

        reconcile: async () => {
          // Non-blocking verify. Bounded + hard-timeout fetches inside; its
          // ONLY job is to flag a mismatch (order-880 guard) or persistent
          // lag in the log. A slow/hanging BFMR read, or any failure here,
          // must never revert the recorded submission — that's why this runs
          // detached and swallows its own errors.
          try {
            const expected = rows[rows.length - 1].trackingNumber;
            const { verdict, actual } = restOn && restCreds
              ? await reconcileReservationRest(makeRestFetch(8_000), restCreds, resRef, expected)
              : await reconcileReservationSubmission(
                  webEmail, webPassword, effectiveMyTrackerId, expected, userId);
            if (verdict !== 'ok') {
              console.error(
                `[${tag}] VERIFY ${verdict.toUpperCase()} for reservation ${reservationId}: ` +
                `${restOn ? `reserve_id=${reservation.reserveId}` : `my_tracker_id=${effectiveMyTrackerId}`} shows tracking_number=${actual ?? '(empty)'} after accept, ` +
                `not the expected ${expected}. Local record stands — check BFMR's portal.`,
              );
            }
          } catch (e) {
            console.warn('[%s] verify could not complete for reservation %s (BFMR read slow/unreachable):', tag, reservationId, e);
          }
        },
      });

      await recordSubmit('ok', `${countSummary(rows.length, 'tracking number')}, qty ${totalQty}`);
      return { status: 200, body: { submitted: rows.length, totalQty, remainingQty: remainingQty - totalQty, linkActions } };
    } catch (e) {
      if (BfmrNotSubmittedError.is(e) || RestNotSubmittedError.is(e)) {
        await recordSubmit('skipped', 'not sent: failed before the request');
      } else {
        await recordSubmit('error', RestPartialAcceptError.is(e) ? 'partly accepted' : 'tracking submit failed', e);
      }
      // A failure before the POST /my-tracker call was ever made (session,
      // tracker-row fetch, or the my_tracker_id match) means BFMR was never
      // asked to record this tracking number — safe to retry, so report it
      // like the other pre-flight 409s above instead of the ambiguous 502
      // that makes the UI warn "may still have reached BFMR".
      if (BfmrNotSubmittedError.is(e) || RestNotSubmittedError.is(e)) {
        return fail(409, e.message);
      }
      if (RestPartialAcceptError.is(e) && e.accepted.length > 0) {
        // BFMR holds these rows already: record them so a retry resubmits only
        // the rest (the idempotency check above would otherwise see nothing
        // recorded and POST the accepted rows a second time).
        try {
          await prisma.bfmrSubmittedShipment.createMany({
            data: e.accepted.map(r => ({ reservationId, qty: r.qty, trackingNumber: r.trackingNumber })),
          });
          await applySubmittedTrackingToLinks(reservationId, e.accepted);
        } catch (recErr) {
          console.warn('[%s] could not record the accepted rows of a partial submit for reservation %s:', tag, reservationId, recErr);
        }
        return fail(502, `${e.message} — the accepted rows (${e.accepted.map(r => r.trackingNumber).join(', ')}) were recorded; submit only the rest.`);
      }
      return fail(502, String(e));
    }
  } catch (e) {
    if (BfmrNotSubmittedError.is(e) || RestNotSubmittedError.is(e)) {
      return fail(409, e.message);
    }
    return fail(502, String(e));
  }
}
