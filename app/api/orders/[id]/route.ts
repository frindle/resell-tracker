import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { resolveOrderPatchDecision, paidByPatchError, loadAndMergeUserEditedFields, parseUserEditedFields } from '@/lib/orderFieldSync';
import { planTitleSave } from '@/lib/orderTitleEdit';
import { deadlineSavePlan } from '@/lib/deliveryDeadline';
import { cleanSubtotal } from '@/lib/costcoReward';
import { syncMemberReward } from '@/lib/memberRewardSync';
import { movePhotosToPool } from '@/lib/unassignedMove';
import { putCardWrite, patchCardWrite } from '@/lib/storeCardWrite';
import { FILES_DIR, UNASSIGNED_DIR } from '@/lib/unassignedPhotos';
import { NextRequest } from 'next/server';
import { deleteOrdersGuarded } from '@/lib/books/commissionService';
import { HttpError } from '@/lib/books/bank/service';
import { matchAfterBuyerChange } from '@/lib/buyerChangeMatch';
import { loadCheaperFills } from '@/lib/timeSensitiveDb';
import { cheaperFillLine } from '@/lib/bgCheaperFill';

function parseAmount(v: unknown): number {
  return parseFloat(String(v ?? '').replace(/,/g, '')) || 0;
}
function parseAmountNullable(v: unknown): number | null {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

/** A path that is not an order number has no order: 404, before it reaches the database as NaN. */
const notAnId = (id: string) => (/^\d+$/.test(id) ? null : Response.json({ error: 'Not found' }, { status: 404 }));

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const sessionUid = await getSessionUserId();
  const userId = resolveExtensionUserId(req, sessionUid);
  const { id } = await params;
  const bad = notAnId(id);
  if (bad) return bad;
  const order = await prisma.order.findUnique({
    where: { id: parseInt(id), userId: userId ?? null },
    include: { buyer: true, card: true },
  });
  if (!order) return Response.json({ error: 'Not found' }, { status: 404 });
  // Flag: BG filled this order on a cheaper commitment than planned (lib/bgCheaperFill.ts). A failed lookup costs only the flag.
  const fills = await loadCheaperFills(order.userId, order.id).catch(() => []);
  return Response.json({ ...order, bgCheaperFill: fills.length ? { lower: Math.round(fills.reduce((s, f) => s + f.lower, 0) * 100) / 100, lines: fills.map(f => cheaperFillLine(order.orderNumber || order.id, f)) } : null });
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

/** The person who pays the user for the order: trimmed text, or null to clear. */
const cleanPaidBy = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const userId = await getSessionUserId();
  scheduleBooksReconcile(userId);
  const { id } = await params;
  const bad = notAnId(id);
  if (bad) return bad;
  const lockErr = await requireOrderUnlocked(parseInt(id), userId ?? null);
  if (lockErr) return lockErr;
  const body = await req.json();
  const orderDate = new Date(body.orderDate);
  if (isNaN(orderDate.getTime())) {
    return Response.json({ error: 'Invalid orderDate' }, { status: 400 });
  }
  try {
  // Detect tracking change so we can re-trigger BG auto-submit. The
  // order-detail form posts via PUT (not PATCH), so without this hook a
  // user who edits tracking on the form would never get it pushed to BG.
  // Treat per-shipment label changes (trackingValues) as a change too —
  // editing those without touching trackingNumbers used to be silent.
  // Optimistic lock: reject if the record has been updated since the
  // client loaded it. The client sends the timestamp it saw on GET as
  // body.__ifUnmodifiedSince (ISO string). Legacy clients that don't
  // send it fall through to the previous last-write-wins behavior so
  // we don't break existing forms mid-deploy.
  const ifUnmodifiedSince = typeof body.__ifUnmodifiedSince === 'string' ? new Date(body.__ifUnmodifiedSince) : null;
  const incomingTracking = body.trackingNumbers || null;
  const incomingTrackingValues = body.trackingValues || null;
  const before = await prisma.order.findUnique({
    where: { id: parseInt(id), userId: userId ?? null },
    select: { trackingNumbers: true, trackingValues: true, updatedAt: true, userEditedAt: true, userEditedFields: true, itemDescription: true, deliveryDeadline: true },
  });
  const trackingChanged = before != null
    && (before.trackingNumbers !== incomingTracking
        || before.trackingValues !== incomingTrackingValues);

  // If the client provided the timestamp it loaded, reject when another
  // USER edit has landed since. Compare against userEditedAt, not
  // updatedAt: background syncs (CC/BFMR/auto-sync) bump updatedAt on
  // every order they touch, which used to 409 any form left open across
  // a sync ("modified by another session" with only one user). The
  // client's loaded updatedAt is always >= the userEditedAt at load time,
  // so userEditedAt > loaded timestamp means a real concurrent edit.
  // Second-precision — clients round-trip ISO strings and Prisma's
  // DateTime is millisecond-precise, so a raw !== would false-positive.
  if (ifUnmodifiedSince && before?.userEditedAt && !isNaN(ifUnmodifiedSince.getTime())) {
    const currentSec = Math.floor(before.userEditedAt.getTime() / 1000);
    const clientSec = Math.floor(ifUnmodifiedSince.getTime() / 1000);
    if (currentSec > clientSec) {
      return Response.json({
        error: 'stale',
        detail: 'Order was modified by another session. Reload and retry.',
        currentUpdatedAt: before.updatedAt.toISOString(),
      }, { status: 409 });
    }
  }

  // Costco Executive reward: a typed amount is kept as the user's; an empty one (null) goes back to the computed figure.
  // Older clients that send neither field leave both alone.
  const typedReward = 'memberReward' in body ? parseAmountNullable(body.memberReward) : undefined;
  const afterReward = typedReward === undefined
    ? parseUserEditedFields(before?.userEditedFields)
    : Array.from(new Set([
      ...parseUserEditedFields(before?.userEditedFields).filter(f => f !== 'memberReward'),
      ...(typedReward != null ? ['memberReward'] : []),
    ]));
  // A title typed here is protected from link syncs; a save that left it
  // alone does not write it (see lib/orderTitleEdit.ts).
  const titlePlan = planTitleSave({
    incoming: body.itemDescription,
    edited: body.__titleEdited,
    stored: before?.itemDescription ?? null,
    editedFields: afterReward,
  });
  // A ship-by date typed here is the user's: link refills (lib/deliveryDeadlineDb.ts) leave it alone.
  // Only a changed value is written and recorded; a save that leaves it (or omits it) keeps what a link filled in.
  const deadlinePlan = deadlineSavePlan(titlePlan.editedFields, before?.deliveryDeadline, body);
  const editedFields = deadlinePlan.fields;
  const fieldsChanged = JSON.stringify(editedFields) !== JSON.stringify(parseUserEditedFields(before?.userEditedFields));
  const rewardFields = {
    ...(typedReward != null ? { memberReward: typedReward } : {}),
    ...(fieldsChanged ? { userEditedFields: JSON.stringify(editedFields) } : {}),
  };
  const cardWrite = await putCardWrite(userId ?? null, parseInt(id), body.cardId, orderDate);
  if (!cardWrite.ok) return Response.json({ error: cardWrite.error }, { status: 400 });
  const order = await prisma.order.update({
    where: { id: parseInt(id), userId: userId ?? null },
    data: {
      platform: body.platform,
      orderNumber: body.orderNumber || null,
      orderDate,
      ...(titlePlan.write ? { itemDescription: titlePlan.value } : {}),
      cost: parseAmount(body.cost),
      shippingCost: parseAmount(body.shippingCost),
      insuranceCost: parseAmount(body.insuranceCost),
      salePrice: parseAmountNullable(body.salePrice),
      buyerId: body.buyerId ? parseInt(body.buyerId) : null,
      paidBy: cleanPaidBy(body.paidBy),
      ...cardWrite.data,
      cashbackAmount: parseAmount(body.cashbackAmount),
      portalCashback: parseAmountNullable(body.portalCashback),
      amexOfferDollars: parseAmountNullable(body.amexOfferDollars),
      amexOfferPoints: parseAmountNullable(body.amexOfferPoints),
      ...('retailerReward' in body ? { retailerReward: parseAmountNullable(body.retailerReward) } : {}),
      ...('merchandiseSubtotal' in body ? { merchandiseSubtotal: cleanSubtotal(parseAmountNullable(body.merchandiseSubtotal)) } : {}),
      ...rewardFields,
      shippingAddress: body.shippingAddress || null,
      notes: body.notes || null,
      groupReferenceId: body.groupReferenceId || null,
      trackingValues: body.trackingValues || null,
      trackingNumbers: incomingTracking,
      overdueAt: body.overdueAt ? new Date(body.overdueAt) : null,
      ...(deadlinePlan.write ? { deliveryDeadline: deadlinePlan.value, deadlineFromLinks: false } : {}),
      ...(trackingChanged ? { trackingSubmittedToBg: false } : {}),
      // Stamp interactive saves (form sends __ifUnmodifiedSince) so the
      // next optimistic-lock check has a user-edit baseline to compare.
      ...(ifUnmodifiedSince ? { userEditedAt: new Date() } : {}),
    },
    include: { buyer: true, card: true },
  });
  const reward = await syncMemberReward(order.id);
  if (reward !== undefined) order.memberReward = reward;

  // If the order has BG commitment links, re-run recalcSalePrice so the
  // commitment-derived salePrice + bgExpectedPayout aren't clobbered by
  // a stale form Save. The order form loads before the link is created,
  // so body.salePrice arrives as null and would otherwise overwrite the
  // derived value. Respects locked — user who wants a manual override
  // must lock the order first.
  const linkCount = await prisma.orderCommitmentLink.count({ where: { orderId: order.id } });
  if (linkCount > 0) {
    const { recalcSalePrice } = await import('@/lib/commitmentSalePrice');
    try { await recalcSalePrice(order.id); }
    catch (e) { console.warn(`[PUT /api/orders/:id] recalcSalePrice failed on ${order.id}:`, e); }
  }

  // Same guard for BFMR reservation links: linking doesn't bump
  // userEditedAt (it's not a form save), so a form opened before the link
  // no longer 409s — its stale salePrice would clobber the link-derived
  // value without this re-derivation.
  const bfmrLinkCount = await prisma.orderBfmrLink.count({ where: { orderId: order.id } });
  if (bfmrLinkCount > 0) {
    const { recalcBfmrSalePrice } = await import('@/lib/bfmrSalePrice');
    try { await recalcBfmrSalePrice(order.id); }
    catch (e) { console.warn(`[PUT /api/orders/:id] recalcBfmrSalePrice failed on ${order.id}:`, e); }
  }

  // And for CC orders: salePrice is derived (sum of per-card paid values,
  // maintained by cardcenter/sync-payments). Re-derive so a stale form
  // save can't clobber it between syncs. Respects locked, like the others.
  const ccSum = await prisma.giftCard.aggregate({
    where: { orderId: order.id, ccPurchasePrice: { not: null } },
    _sum: { ccPurchasePrice: true },
  });
  if (ccSum._sum.ccPurchasePrice != null && ccSum._sum.ccPurchasePrice > 0) {
    const salePrice = Math.round(ccSum._sum.ccPurchasePrice * 100) / 100;
    await prisma.order.updateMany({ where: { id: order.id, locked: false }, data: { salePrice } });
  }

  if (trackingChanged && order.trackingNumbers) {
    const { autoSubmitTrackingForOrders } = await import('@/lib/autoSubmitTracking');
    console.log(`[bg-submit/put] tracking changed on order ${order.id}, before="${before?.trackingNumbers ?? ''}" after="${order.trackingNumbers}"`);
    // Await so the response — and the form's subsequent router.refresh()
    // — sees the final post-submission state. Without this, the form
    // reloads while autoSubmitTrackingForOrders is still in flight and
    // the page momentarily shows "tracking not submitted" / "no tracking
    // in group" before flipping correct a moment later.
    try {
      await autoSubmitTrackingForOrders(userId ?? null, [order.id], 'put');
    } catch { /* helper logs its own errors; don't fail the save */ }
    // Re-read the order so trackingSubmittedToBg etc. reflect the post-submit state.
    const refreshed = await prisma.order.findUnique({
      where: { id: parseInt(id), userId: userId ?? null },
      include: { buyer: true, card: true },
    });
    if (refreshed) return Response.json(refreshed);
  }
  // If recalc ran, the response `order` still has the stale (pre-recalc)
  // salePrice. Re-read so the client sees the recalc-derived value.
  if (linkCount > 0) {
    const post = await prisma.order.findUnique({
      where: { id: parseInt(id), userId: userId ?? null },
      include: { buyer: true, card: true },
    });
    if (post) return Response.json(post);
  }
  return Response.json(order);
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[PUT /api/orders/:id]', msg);
    return Response.json({ error: msg }, { status: 500 });
  }
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const sessionUid = await getSessionUserId();
  const userId = resolveExtensionUserId(req, sessionUid);
  scheduleBooksReconcile(userId);
  const { id } = await params;
  const bad = notAnId(id);
  if (bad) return bad;
  const body = await req.json() as Record<string, unknown>;

  // The lock is the user's "this is settled" switch and rightly blocks routine
  // edits. It must NOT block a correction the order's own data forces. That is
  // the same reasoning lib/orderReturns.ts states for recalcReturnedCost and
  // lib/bfmrSalePrice.ts for recalcBfmrSalePrice, both of which deliberately
  // carry no `locked: false` guard: the lock must not block the correction a
  // return itself is supposed to trigger.
  //
  // Order 832 is the case. A return dropped the cost basis, OrderForm recomputed
  // cashback to the correct netted figure -- $36.00, being (899.97 - 299.99) at
  // 6% -- auto-PATCHed it, and this guard rejected the write because the order
  // had been locked when it was paid. The right number, permanently unable to
  // persist, with the UI retrying on every edit forever.
  //
  // Scoped as narrowly as it goes: ONLY a patch whose single field is
  // cashbackAmount is exempt. Any other field, or cashbackAmount sent alongside
  // anything else, still hits the lock. This covers the derived-value correction
  // without opening locked orders to general editing.
  const { reject, patchKeys, isCashbackOnlyCorrection } = resolveOrderPatchDecision(body);
  if (!isCashbackOnlyCorrection) {
    const lockErr = await requireOrderUnlocked(parseInt(id), userId ?? null);
    if (lockErr) return lockErr;
  }

  // An empty / no-patchable-fields PATCH is never valid: reject it and write
  // nothing. (Regression guard — this 400 must survive the per-field change.)
  if (reject) {
    return Response.json({ error: 'No patchable fields provided' }, { status: 400 });
  }

  if ('bgPaidAmount' in body || 'bgPaidAt' in body) {
    const stored = await prisma.order.findFirst({ where: { id: parseInt(id), userId: userId ?? null }, select: { paidBy: true } });
    const err = paidByPatchError(body, stored?.paidBy ?? null);
    if (err) return Response.json({ error: err }, { status: 400 });
  }

  // Only allow specific fields to be patched
  const data: Record<string, unknown> = {};
  for (const key of patchKeys) {
    data[key] = body[key];
  }
  // Record WHICH fields the user hand-edited so sync/import can protect
  // exactly those (and only those) from scrape overwrites. Editing cardId
  // must never implicitly protect shippingAddress — hence per-field, not the
  // whole-order userEditedAt stamp. Reached only when there ARE patchable
  // fields (the reject guard above returned otherwise).
  data.userEditedFields = await loadAndMergeUserEditedFields(prisma, parseInt(id), userId ?? null, patchKeys);
  // A typed ship-by date is the user's, not a link's.
  if ('deliveryDeadline' in data) data.deadlineFromLinks = false;
  // cardId is a Prisma Int? relation — coerce a numeric string to int and treat
  // null/'' as unassign, so the raw body value never reaches Prisma as a string.
  if ('cardId' in data) {
    const cardError = await patchCardWrite(userId ?? null, parseInt(id), data);
    if (cardError) return Response.json({ error: cardError }, { status: 400 });
  }
  // buyerId is likewise a nullable Int (BFMR Buyer group); null/'' unassigns.
  if ('buyerId' in data) {
    data.buyerId = data.buyerId == null || data.buyerId === '' ? null : parseInt(data.buyerId as string);
    // Reassigning the group resolves a "Wrong group" flag; the next sync re-evaluates it.
    if (!('buyerMismatch' in data)) data.buyerMismatch = false;
  }
  if ('paidBy' in data) data.paidBy = cleanPaidBy(data.paidBy);
  if ('bgPaidAmount' in data) data.bgPaidAmount = parseAmountNullable(data.bgPaidAmount);
  if ('bgPaidAt' in data) data.bgPaidAt = data.bgPaidAt ? new Date(data.bgPaidAt as string) : null;
  // Marking paid should always clear the overdue flag
  if (data.salePriceSynced === true) data.overdueAt = null;
  // Costco reward fields arrive as numbers or strings; store numbers (a bad subtotal is unknown, never a guess).
  if ('memberReward' in data) {
    data.memberReward = parseAmountNullable(data.memberReward);
    // An emptied reward goes back to the computed figure: it is no longer the user's.
    if (data.memberReward == null) {
      data.userEditedFields = JSON.stringify(parseUserEditedFields(data.userEditedFields as string).filter(f => f !== 'memberReward'));
    }
  }
  if ('retailerReward' in data) data.retailerReward = parseAmountNullable(data.retailerReward);
  if ('merchandiseSubtotal' in data) data.merchandiseSubtotal = cleanSubtotal(parseAmountNullable(data.merchandiseSubtotal));

  try {
    // If tracking changed, reset the submitted-to-BG flag so the auto-submit
    // helper re-attempts. Without this, a manually edited tracking would
    // never be re-sent. Cover trackingValues too — per-shipment label edits
    // are still user-meaningful changes that warrant a resubmit.
    let trackingChanged = false;
    const touchesNumbers = Object.prototype.hasOwnProperty.call(data, 'trackingNumbers');
    const touchesValues = Object.prototype.hasOwnProperty.call(data, 'trackingValues');
    if (touchesNumbers || touchesValues) {
      const before = await prisma.order.findUnique({
        where: { id: parseInt(id) },
        select: { trackingNumbers: true, trackingValues: true },
      });
      if (before) {
        const numsDiff = touchesNumbers && before.trackingNumbers !== data.trackingNumbers;
        const valsDiff = touchesValues && before.trackingValues !== data.trackingValues;
        if (numsDiff || valsDiff) {
          trackingChanged = true;
          data.trackingSubmittedToBg = false;
        }
      }
    }
    const buyerBefore = 'buyerId' in data ? (await prisma.order.findUnique({ where: { id: parseInt(id) }, select: { buyerId: true } }))?.buyerId : undefined;
    const order = await prisma.order.update({
      where: { id: parseInt(id), userId: userId ?? null },
      data,
    });
    if ('buyerId' in data) await matchAfterBuyerChange(userId ?? null, [{ id: order.id, before: buyerBefore, after: order.buyerId }]);
    if (patchKeys.some(k => k === 'cost' || k === 'merchandiseSubtotal' || k === 'memberReward')) {
      const reward = await syncMemberReward(order.id);
      if (reward !== undefined) order.memberReward = reward;
    }
    if (trackingChanged && order.trackingNumbers) {
      const { autoSubmitTrackingForOrders } = await import('@/lib/autoSubmitTracking');
      // Fire-and-forget — errors land in logs.
      void autoSubmitTrackingForOrders(userId ?? null, [order.id], 'patch');
    }
    return Response.json(order);
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[PATCH /api/orders/:id]', msg);
    return Response.json({ error: msg }, { status: 500 });
  }
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}


export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const userId = await getSessionUserId();
  scheduleBooksReconcile(userId);
  const { id } = await params;
  const bad = notAnId(id);
  if (bad) return bad;
  const lockErr = await requireOrderUnlocked(parseInt(id), userId ?? null);
  if (lockErr) return lockErr;
  const order = await prisma.order.findUnique({ where: { id: parseInt(id), userId: userId ?? null }, select: { orderNumber: true, groupReferenceId: true } });
  if (!order) return new Response(null, { status: 404 });
  // A paid commission blocks the delete (409); unpaid ones cascade and their postings are reversed (deleteOrdersGuarded).
  const oid = parseInt(id);
  try {
    await deleteOrdersGuarded(userId ?? null, async () => [oid], async () => {
      // The photos rejoin the unassigned pool (onDelete SetNull), which reads its
      // files from UNASSIGNED_DIR, so move them there first.
      // A photo uploaded straight onto the order may have no owner; the pool lists by owner.
      if (userId != null) await prisma.orderAttachment.updateMany({ where: { orderId: oid, userId: null }, data: { userId } });
      const photos = await prisma.orderAttachment.findMany({ where: { orderId: oid }, select: { filename: true } });
      await movePhotosToPool(photos.map(p => p.filename), oid, { filesDir: FILES_DIR, unassignedDir: UNASSIGNED_DIR });
      await prisma.order.delete({ where: { id: oid, userId: userId ?? null } });
    });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
  for (const num of [order.orderNumber, order.groupReferenceId].filter(Boolean) as string[]) {
    await prisma.bfmrSkip.upsert({ where: { orderNumber: num }, create: { orderNumber: num }, update: {} });
  }
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/orders/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
