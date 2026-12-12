import { prisma, getSetting } from '@/lib/db';
import { pushReservationOrderNumber } from '@/lib/bfmrWeb';
import { shouldPushOrderNumber, shouldPushOrderNumberRest, restLinkRowUpdate } from '@/lib/bfmrPushGate';
import { isRestWrites } from '@/lib/bfmrTransport';
import { makeRestFetch, pushOrderNumberRest } from '@/lib/bfmrRestFlows';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome, qtySummary } from '@/lib/groupActionLabels';
import type { GroupActionSource } from '@/lib/groupActionLabels';
import type { BfmrReservation } from '@/app/generated/prisma/client';

// Push an order number to BFMR for one order-to-reservation link. Used by the manual link route and by the
// automatic matcher (source 'auto'). Never throws on a BFMR failure: the failure is returned, logged and recorded
// as a group_action row, and the link stays.
export async function pushBfmrOrderNumber(p: {
  uid: number;
  order: { id: number; orderNumber: string | null };
  reservation: BfmrReservation;
  linkQuantity: number;
  source: GroupActionSource;
}): Promise<Record<string, unknown> | null> {
  const { uid, order, reservation, linkQuantity, source } = p;
  // Push the order number to BFMR. ONE shape covers both cases: BFMR has no
  // split endpoint, and reducing qty on the row while assigning the order
  // number IS the split -- it peels off the assigned units, marks them
  // Purchased, and leaves the remainder as its own reservation awaiting a
  // second order number. Posting the row's current qty just sets the order
  // number. Captured from BFMR's own "Multiple Order No." flow; see
  // lib/bfmrWeb.ts pushReservationOrderNumber.
  //
  // Correction to what a previous comment here claimed: linking 3-to-Amazon
  // did NOT work while 2-to-Walmart failed. Nothing here has ever pushed
  // anything. The guard below also required reservation.myTrackerId, and
  // measured live 2026-08-25 that column is null on 708/708 reservations --
  // so the push was skipped every time, silently, for every link ever made.
  //
  // The push needs exactly ONE thing from our own records: myTrackerId. It
  // used to also require reserveId/dealId/itemId and then parseInt() the
  // base64 ones, which is NaN -> null in the payload. Everything numeric now
  // comes from BFMR's own live row (lib/bfmrWeb.ts pushReservationOrderNumber).
  //
  // Whether to push at all lives in lib/bfmrPushGate.ts, with its cases. It
  // used to be an inline `!existing && ...`, meaning "only the very first
  // time this exact link row is created" -- so link-then-adjust-qty, the
  // normal flow since 389b575 put the qty box on the row, never pushed.
  const restOn = isRestWrites((await getSetting(uid, 'bfmr_write_transport'))?.value);
  const gate = restOn
    ? shouldPushOrderNumberRest({
        orderNumber: order.orderNumber,
        reserveId: reservation.reserveId,
        reservationBfmrOrderId: reservation.bfmrOrderId,
        quantity: linkQuantity,
        reservationQty: reservation.qty,
      })
    : shouldPushOrderNumber({
        orderNumber: order.orderNumber,
        myTrackerId: reservation.myTrackerId,
        reservationBfmrOrderId: reservation.bfmrOrderId,
        quantity: linkQuantity,
        reservationQty: reservation.qty,
      });
  let bfmrPush: Record<string, unknown> | null = null;
  if (!gate.push) {
    // Loud, not silent: a skipped push is the condition that made this a
    // no-op on 708/708 reservations without ever saying so. Only reported
    // when there was an order number to push in the first place.
    if (order.orderNumber) {
      bfmrPush = { pushed: false, reason: gate.reason };
      console.warn(source === 'manual'
        ? `[bfmr/links] not pushing order ${order.orderNumber} for reservation ${reservation.id}: ${gate.reason}`
        : `[bfmr/auto-push] not pushing for reservation ${reservation.id}: ${gate.reason}`);
    }
  } else {
    // The gate only returns push:true once both are present; re-read here so
    // the types follow, rather than asserting non-null.
    const orderNumber = order.orderNumber;
    const myTrackerId = reservation.myTrackerId;
    // One group_action row per push attempt (error undefined = the call returned).
    const recordPush = (split: boolean | null, error?: unknown) => recordGroupAction({
      userId: uid, group: 'BFMR', action: 'push_order_number', orderId: order.id, reservationId: reservation.id,
      source, ...groupActionOutcome(error),
      summary: error !== undefined ? 'order number push failed' : split ? `order number pushed, ${qtySummary(reservation.qty, linkQuantity)}` : 'order number pushed',
      detail: { orderNumber, quantity: linkQuantity, reservationQty: reservation.qty, transport: restOn ? 'rest' : 'web' },
    });
    if (orderNumber && restOn) {
      try {
        const [k, s] = await Promise.all([getSetting(uid, 'bfmr_api_key'), getSetting(uid, 'bfmr_api_secret')]);
        if (!k?.value || !s?.value) {
          bfmrPush = { pushed: false, reason: 'BFMR API key/secret not configured' };
        } else {
          const result = await pushOrderNumberRest(
            makeRestFetch(30_000), { apiKey: k.value, apiSecret: s.value },
            reservation, linkQuantity, orderNumber, { precheck: true },
          );
          bfmrPush = { pushed: true, split: result.split, bfmrQty: result.bfmrQty, ...(result.unverified ? { unverified: true } : {}) };
          await recordPush(result.split);
          // NOTE: on the REST path `split` comes from the LOCAL reservation
          // qty (the web path used BFMR's live qty). After a split, mark the
          // reservation stale so the next sync re-reads both rows.
          await prisma.bfmrReservation.update({
            where: { id: reservation.id },
            // unverified: BFMR's reply and the follow-up lookup both proved nothing. Record the
            // number (so no Retry is offered and no second push is made) but mark the row stale
            // so the next sync corrects it.
            data: restLinkRowUpdate(result, orderNumber),
          });
        }
      } catch (e) {
        bfmrPush = { pushed: false, reason: String(e) };
        await recordPush(null, e);
        if (source === 'manual') console.warn('[bfmr/links] failed to push order number to BFMR (REST):', e);
        else console.warn('[bfmr/auto-push] push failed (REST) for reservation %s:', reservation.id, String(e).slice(0, 160));
      }
    } else if (orderNumber && myTrackerId != null) {
      try {
        const [emailRow, passwordRow] = await Promise.all([
          getSetting(uid, 'bfmr_email'),
          getSetting(uid, 'bfmr_password'),
        ]);
        if (!emailRow?.value || !passwordRow?.value) {
          bfmrPush = { pushed: false, reason: 'BFMR web credentials not configured' };
        } else {
          const result = await pushReservationOrderNumber(
            emailRow.value, passwordRow.value,
            myTrackerId, linkQuantity, orderNumber, uid,
          );
          bfmrPush = { pushed: true, split: result.split, bfmrQty: result.bfmrQty };
          await recordPush(result.split);
          // After a split BFMR holds two rows where we recorded one, and the
          // remainder's RID is not in the response. Mark this reservation stale
          // so the next sync re-reads both rows; without it the second link
          // would target the pre-split row. `split` comes from BFMR's own
          // current qty, not our possibly-stale local qty.
          await prisma.bfmrReservation.update({
            where: { id: reservation.id },
            data: result.split
              ? { bfmrOrderId: orderNumber, lastSyncedAt: new Date(0) }
              : { bfmrOrderId: orderNumber },
          });
        }
      } catch (e) {
        bfmrPush = { pushed: false, reason: String(e) };
        await recordPush(null, e);
        if (source === 'manual') console.warn('[bfmr/links] failed to push order_id to BFMR:', e);
        else console.warn('[bfmr/auto-push] push failed (web) for reservation %s:', reservation.id, String(e).slice(0, 160));
      }
    }
  }
  return bfmrPush;
}
