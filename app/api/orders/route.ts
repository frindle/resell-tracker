import { defaultCardCenterBuyerId, isGiftCardDescription } from '@/lib/cardCenterDefault';
import { postCardError } from '@/lib/storeCardWrite';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { poolPhotosForOrders } from '@/lib/poolPhotosForOrders';
import { prisma } from '@/lib/db';
import type { Prisma } from '@/app/generated/prisma/client';
import { deleteOrdersGuarded } from '@/lib/books/commissionService';
import { HttpError } from '@/lib/books/bank/service';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { ordersOverLink } from '@/lib/commitmentUnits';
import { loadCommitmentUnits } from '@/lib/commitmentUnitsDb';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { NextRequest } from 'next/server';
import { splitOrderCards } from '@/lib/orderCards';
import { costcoReward, cleanSubtotal } from '@/lib/costcoReward';
import { rewardRate } from '@/lib/memberRewardSync';
import { loadPendingLookups } from '@/lib/pendingLookupsDb';
import { loadDeliveryVsReceived } from '@/lib/deliveryVsReceivedDb';
import { deliveryDisplay, expectedOf } from '@/lib/deliveryVsReceived';

function parseAmount(v: unknown): number {
  return parseFloat(String(v ?? '').replace(/,/g, '')) || 0;
}
function parseAmountNullable(v: unknown): number | null {
  const n = parseFloat(String(v ?? '').replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

// The order columns app/orders/page.tsx reads (its Order type).
const PAGE_FIELDS = {
  id: true, platform: true, orderNumber: true, orderDate: true, createdAt: true, itemDescription: true, notes: true, sourceUrl: true, trackingNumbers: true,
  cost: true, shippingCost: true, insuranceCost: true, returnedCost: true, cashbackAmount: true, portalCashback: true, amexOfferDollars: true,
  retailerReward: true, memberReward: true, salePrice: true, salePriceSynced: true, trackingSubmittedToBg: true,
  bgExpectedPayout: true, bgPaidAmount: true, bgClaimPaidAmount: true, bgShortPaid: true, bgCredited: true, paidBy: true, belowCostAlert: true,
  buyerMismatch: true, bfmrReceived: true, bfmrStatus: true, bfmrRejectedItems: true, overdueAt: true, deliveryDeadline: true, shippedAt: true,
  lost: true, locked: true, cancelled: true, noRushBonusPercent: true, delayedShipping: true,
} as const;
// Read only here, to work out the pending lookup and the delivery badge; not sent to the page.
const SERVER_ONLY_FIELDS = {
  cardId: true, shippingAddress: true, bgPaidAt: true,
  expectedDeliveryStart: true, expectedDeliveryEnd: true, expectedDeliverySource: true, expectedDeliverySeenAt: true,
} as const;
const RELATIONS = {
  giftCards: { select: { value: true, ccSubmittedAt: true, ccGiftCardId: true, cardNumber: true } },
  commitmentLinks: { select: { id: true, quantity: true, commitment: { select: { trackingDueAt: true, trackingLinkState: true, status: true } } } },
  bfmrLinks: { select: { id: true, quantity: true, trackingNumber: true, reservation: { select: { status: true, qty: true, trackingNumber: true, submittedShipments: { select: { trackingNumber: true, qty: true } } } } } },
  returns: { select: { status: true, quantity: true, returnTracking: true } },
  commissions: { select: { amountCents: true } },
  attachments: { where: { mimeType: 'application/pdf', OR: [{ sourceKey: { startsWith: 'return-label:' } }, { sourceKey: { startsWith: 'email-label:' } }] }, select: { id: true, sourceKey: true } },
  _count: { select: { attachments: true } },
} satisfies Prisma.OrderInclude;

// Optional query params:
//   ?limit=N        default 1000, max 5000 — caps how many orders come back.
//   ?offset=N       default 0 — for basic page-through.
//   ?since=<ISO>    filter to orders created on/after this date.
//   ?all=1          bypass the default limit (returns everything). Existing
//                   /orders page can opt-in explicitly if it needs it.
// Response is an array as before. X-Total-Count header carries the full
// matching count so a client can know it hit the cap.
export async function GET(req: NextRequest) {
  try {
  const sessionUid = await getSessionUserId();
  const userId = resolveExtensionUserId(req, sessionUid);
  const url = new URL(req.url);
  const wantAll = url.searchParams.get('all') === '1';
  const rawLimit = parseInt(url.searchParams.get('limit') ?? '') || 1000;
  const limit = wantAll ? undefined : Math.min(Math.max(rawLimit, 1), 5000);
  const offset = Math.max(parseInt(url.searchParams.get('offset') ?? '') || 0, 0);
  const sinceRaw = url.searchParams.get('since');
  const since = sinceRaw ? new Date(sinceRaw) : null;

  const where = {
    ...(userId ? { userId } : { userId: null }),
    ignoredByRule: false,
    ...(since && !isNaN(since.getTime()) ? { createdAt: { gte: since } } : {}),
  };

  const withCards = url.searchParams.get('withCards') === '1';
  const page = {
    where,
    orderBy: { createdAt: 'desc' },
    ...(limit != null ? { take: limit } : {}),
    ...(offset > 0 ? { skip: offset } : {}),
  } as const;
  const [orders, total] = await Promise.all([
    withCards
      ? prisma.order.findMany({ ...page, select: { ...PAGE_FIELDS, ...SERVER_ONLY_FIELDS, ...RELATIONS, card: { select: { id: true } }, buyer: { select: { name: true } } } })
      : prisma.order.findMany({ ...page, include: { buyer: true, card: true, ...RELATIONS } }),
    prisma.order.count({ where }),
  ]);

  const pending = await loadPendingLookups(userId ?? null, orders).catch(() => new Map());
  const delivery = await loadDeliveryVsReceived(userId ?? null, orders).catch(() => new Map());
  const units = await loadCommitmentUnits(orders.map(o => o.id)).catch(() => null);
  // BgReturnTask has no relation on Order (plain orderId), so its accepted/damaged rows are fetched separately.
  const bgRows = orders.length === 0 ? [] : await prisma.bgReturnTask.findMany({
    where: { orderId: { in: orders.map(o => o.id) }, voided: false, OR: [{ effect: { not: null } }, { damaged: true }] },
    select: { orderId: true, status: true, effect: true, damaged: true, discount: true },
    orderBy: { id: 'asc' },
  }).catch(() => []);
  const bgByOrder = new Map<number, { status: string; effect: string | null; damaged: boolean; discount: number | null }[]>();
  for (const { orderId, ...t } of bgRows) {
    if (orderId == null) continue;
    const list = bgByOrder.get(orderId) ?? [];
    list.push(t);
    bgByOrder.set(orderId, list);
  }
  const now = new Date();
  const overLinks = units ? ordersOverLink(units.links, units.counts) : null;
  // One label is enough for the list. Cut here, not with `take`: with one, Prisma cannot split the order ids and the query fails on a long list.
  const withPending = orders.map(o => ({ ...o, attachments: o.attachments.slice(0, 1), bgTasks: bgByOrder.get(o.id) ?? [], commitOverLink: overLinks?.get(o.id) ?? null, pendingLookup: pending.get(o.id) ?? null, delivery: deliveryDisplay(delivery.get(o.id), expectedOf(o), now) }));

  // ?withCards=1 (the Orders page): each card (with its rates) once in a map, not repeated on every order, and only the
  // fields the page reads. Without it the response is the plain array of full orders with the card's own columns.
  let body: unknown = withPending;
  if (withCards) {
    // Set to undefined, JSON leaves them out.
    const hidden = Object.fromEntries(Object.keys(SERVER_ONLY_FIELDS).map(k => [k, undefined]));
    for (const o of withPending) Object.assign(o, hidden);
    const cardIds = [...new Set(withPending.flatMap(o => (o.card ? [o.card.id] : [])))];
    const cards = cardIds.length === 0 ? [] : await prisma.creditCard.findMany({ where: { id: { in: cardIds } }, include: { merchantRates: true, rateHistory: true } });
    body = splitOrderCards(withPending, cards);
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'X-Total-Count': String(total),
    },
  });
  } catch (e) {
    reportRouteFailure('app/api/orders/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE() {
  try {
  const userId = await getSessionUserId();
  scheduleBooksReconcile(userId);
  // Locked (settled) orders stay, as with the single delete; the rest hand their photos back to the pool first.
  const where = { ...(userId ? { userId } : { userId: null }), locked: false };
  // Refuses the whole operation (409) if any of these orders has a paid commission; unpaid ones cascade and are reversed.
  try {
    const count = await deleteOrdersGuarded(userId ?? null, async () => (await prisma.order.findMany({ where, select: { id: true } })).map(o => o.id), async ids => {
      await poolPhotosForOrders(ids, userId ?? null);
      return (await prisma.order.deleteMany({ where: { ...where, id: { in: ids } } })).count;
    }, true);
    return Response.json({ deleted: count });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
  } catch (e) {
    reportRouteFailure('app/api/orders/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
  const userId = await getSessionUserId();
  scheduleBooksReconcile(userId);
  const body = await req.json();
  const orderDate = new Date(body.orderDate);
  if (isNaN(orderDate.getTime())) {
    return Response.json({ error: 'Invalid orderDate' }, { status: 400 });
  }
  // An order drafted from a photo: if another photo of the same purchase
  // already made it (same order number, or same store, day and cost), hand
  // back that order instead of creating a second one.
  if (body.fromPhoto === true) {
    const same = await findSameOrder(userId, body.platform, body.orderNumber || null, orderDate, parseAmount(body.cost));
    if (same) return Response.json({ ...same, existing: true }, { status: 200 });
  }
  // Costco Executive reward: a typed amount is the user's (kept from recompute), else figured from the order.
  const merchandiseSubtotal = cleanSubtotal(parseAmountNullable(body.merchandiseSubtotal));
  const typedReward = parseAmountNullable(body.memberReward);
  const memberReward = typedReward
    ?? costcoReward({ platform: body.platform, cost: parseAmount(body.cost) }, await rewardRate(userId ?? null));
  const retiredCardError = postCardError(body.cardId);
  if (retiredCardError) return Response.json({ error: retiredCardError }, { status: 400 });
  const order = await prisma.order.create({
    data: {
      userId: userId ?? null,
      platform: body.platform,
      orderNumber: body.orderNumber || null,
      orderDate,
      itemDescription: body.itemDescription || null,
      cost: parseAmount(body.cost),
      shippingCost: parseAmount(body.shippingCost),
      insuranceCost: parseAmount(body.insuranceCost),
      salePrice: parseAmountNullable(body.salePrice),
      salePriceSynced: false,
      buyerId: body.buyerId ? parseInt(body.buyerId)
        : isGiftCardDescription(body.itemDescription) ? defaultCardCenterBuyerId(null, await prisma.buyer.findMany({ select: { id: true, name: true } })) : null,
      cardId: body.cardId ? parseInt(body.cardId) : null,
      cashbackAmount: parseAmount(body.cashbackAmount),
      portalCashback: parseAmountNullable(body.portalCashback),
      amexOfferDollars: parseAmountNullable(body.amexOfferDollars),
      amexOfferPoints: parseAmountNullable(body.amexOfferPoints),
      merchandiseSubtotal,
      memberReward,
      retailerReward: parseAmountNullable(body.retailerReward),
      ...(typedReward != null || body.deliveryDeadline ? { userEditedFields: JSON.stringify([...(typedReward != null ? ['memberReward'] : []), ...(body.deliveryDeadline ? ['deliveryDeadline'] : [])]) } : {}),
      shippingAddress: body.shippingAddress || null,
      notes: body.notes || null,
      overdueAt: body.overdueAt ? new Date(body.overdueAt) : null,
      deliveryDeadline: body.deliveryDeadline ? new Date(body.deliveryDeadline) : null,
    },
    include: { buyer: true, card: { include: { merchantRates: true, rateHistory: true } } },
  });
  return Response.json(order, { status: 201 });
  } catch (e) {
    reportRouteFailure('app/api/orders/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

/** The user's order that is the same purchase as a photo draft, if any. */
async function findSameOrder(userId: number | null, platform: string, orderNumber: string | null, orderDate: Date, cost: number) {
  const norm = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (orderNumber && norm(orderNumber).length >= 4) {
    const byNumber = await prisma.order.findMany({ where: { userId, orderNumber: { not: null } }, select: { id: true, platform: true, orderNumber: true, orderDate: true, itemDescription: true } });
    const hit = byNumber.find(o => norm(o.orderNumber) === norm(orderNumber));
    if (hit) return hit;
  }
  const day = orderDate.toISOString().slice(0, 10);
  const from = new Date(`${day}T00:00:00.000Z`);
  const near = await prisma.order.findMany({
    where: { userId, orderDate: { gte: new Date(from.getTime() - 86_400_000), lt: new Date(from.getTime() + 2 * 86_400_000) } },
    select: { id: true, platform: true, orderNumber: true, orderDate: true, itemDescription: true, cost: true },
  });
  const hit = near.find(o => norm(o.platform) === norm(platform) && o.orderDate.toISOString().slice(0, 10) === day && Math.abs(o.cost - cost) < 0.01);
  if (!hit) return null;
  const { cost: _c, ...rest } = hit;
  void _c;
  return rest;
}
