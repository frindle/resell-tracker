// The Link box's choices for one bank row, read from the database. Only what the link action would accept is offered:
// a charge's open orders (not cancelled, blocked or Darkbloom, on the row's card or no card, not paid in full), and a
// credit's returns with refund left or orders whose sale payment it can be. Ranking is lib/books/bank/linkCandidates.ts.
import { prisma } from '../../db';
import { formatOrderDateIso, isDateOnlyOrderDate } from '../../formatOrderDate.ts';
import { laDay } from '../dates.ts';
import { cents } from '../money.ts';
import { costIsChargeTotal, expectedChargeCents, orderCovered, type MatchOrder } from '../match.ts';
import { isGiftCardOrder } from '../orderPostings.ts';
import { loadPayoutOrders } from './payoutOrders.ts';
import { rankCandidates, type LinkCandidate } from './linkCandidates.ts';

/** Without typed text, orders and returns this many days before the row (and a week after) are offered. */
export const LOOKBACK_DAYS = 120;
const AHEAD_DAYS = 7;
const MAX_ROWS = 400;

const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86400000);
const orderDayOf = (d: Date) => (isDateOnlyOrderDate(d) ? formatOrderDateIso(d) : laDay(d));

/** The text, read for a database search: words of an order number, item or shop, or a bare #id. */
function textWhere(q: string) {
  const x = q.trim().replace(/^r#/i, '').replace(/^#/, '');
  if (!x) return null;
  const word = x.split(/\s+/)[0];
  return {
    OR: [
      { orderNumber: { contains: x } },
      ...(/^\d{1,9}$/.test(x) ? [{ id: Number(x) }] : []),
      { itemDescription: { contains: word } },
      { platform: { contains: word } },
    ],
  };
}

type Row = { id: number; amountCents: number; postedDate: string; account: { creditCardId: number | null } };

async function chargeCandidates(userId: number, t: Row, q: string): Promise<LinkCandidate[]> {
  const near = { orderDate: { gte: shiftDay(t.postedDate, -LOOKBACK_DAYS), lte: shiftDay(t.postedDate, AHEAD_DAYS) } };
  const named = textWhere(q);
  const card = t.account.creditCardId;
  // the link action takes an order on the row's card or on no card
  const all = await prisma.order.findMany({
    where: {
      userId, cancelled: false, blockedAddressPattern: null, darkbloomCategory: null,
      AND: [...(card != null ? [{ OR: [{ cardId: card }, { cardId: null }] }] : []), named ? { OR: [near, named] } : near],
    },
    orderBy: { orderDate: 'desc' }, take: MAX_ROWS,
  });
  const sums = all.length ? await prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_charge', refId: { in: all.map(o => o.id) } }, _sum: { amountCents: true } }) : [];
  const linked = new Map(sums.map(g => [g.refId, g._sum.amountCents ?? 0]));
  const out: LinkCandidate[] = [];
  for (const o of all) {
    const day = orderDayOf(o.orderDate);
    const mo: MatchOrder = {
      id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: day, cardId: o.cardId, cost: o.cost, shippingCost: o.shippingCost,
      insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: o.cancelled,
      costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl), linkedCents: linked.get(o.id) ?? 0,
    };
    if ((mo.linkedCents ?? 0) > 0 && orderCovered(mo)) continue; // the link action refuses it: paid in full
    const e = expectedChargeCents(mo), l = mo.linkedCents ?? 0;
    out.push({
      key: `o:${o.id}`, kind: 'charge', orderId: o.id, orderNumber: o.orderNumber, platform: o.platform, day, item: o.itemDescription,
      cents: Math.max(0, e.min - l), ...(e.max !== e.min ? { maxCents: Math.max(0, e.max - l) } : {}),
      tags: [...(l > 0 ? ['partly charged'] : []), ...(o.cardId == null ? ['no card'] : [])],
      body: { action: 'link', orderId: o.id },
    });
  }
  return out;
}

async function creditCandidates(userId: number, t: Row, q: string): Promise<LinkCandidate[]> {
  const lo = shiftDay(t.postedDate, -LOOKBACK_DAYS), hi = shiftDay(t.postedDate, AHEAD_DAYS);
  const named = textWhere(q);
  const out: LinkCandidate[] = [];

  // A return's refund: a return with refund left (or none entered yet), opened or refunded near the row, or on the order the text names.
  const near = { OR: [{ refundedAt: { gte: lo, lte: hi } }, { refundedAt: null, createdAt: { gte: lo, lte: hi } }] };
  const retId = /^r#(\d{1,9})$/i.exec(q.trim());
  const rets = await prisma.orderReturn.findMany({
    where: { order: { userId }, ...(retId ? { OR: [near, { id: Number(retId[1]) }] } : named ? { OR: [near, { order: named }] } : near) },
    include: { order: { select: { id: true, orderNumber: true, platform: true } } }, orderBy: { id: 'desc' }, take: MAX_ROWS,
  });
  const refunded = rets.length ? await prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_refund', refId: { in: rets.map(r => r.id) } }, _sum: { amountCents: true } }) : [];
  const got = new Map(refunded.map(g => [g.refId, g._sum.amountCents ?? 0]));
  for (const r of rets) {
    const left = r.refundAmount == null ? null : cents(r.refundAmount) - (got.get(r.id) ?? 0);
    if (left != null && left <= 0) continue;
    out.push({
      key: `r:${r.id}`, kind: 'refund', orderId: r.order.id, returnId: r.id, orderNumber: r.order.orderNumber, platform: r.order.platform,
      day: r.refundedAt ? laDay(r.refundedAt) : null, item: r.itemName, cents: left,
      tags: ['return', ...(left == null ? ['refund not entered'] : [])], body: { action: 'link', returnId: r.id },
    });
  }

  // A sale's payment, for an order with no return (the link action sends any other order's credit to its returns).
  const withReturns = new Set((await prisma.orderReturn.findMany({ where: { order: { userId } }, select: { orderId: true }, distinct: ['orderId'] })).map(r => r.orderId));
  const x = q.trim().toLowerCase();
  const { all } = await loadPayoutOrders(userId);
  const waiting = new Set<number>();
  for (const p of all) {
    waiting.add(p.orderId);
    if (p.preFeed || p.openCents <= 0 || withReturns.has(p.orderId)) continue;
    const inWindow = p.paidDay >= laDay(lo) && p.paidDay <= laDay(hi);
    const textHit = x !== '' && [p.orderNumber, p.itemDescription, p.platform, String(p.orderId)].some(v => v != null && String(v).toLowerCase().includes(x.replace(/^#/, '')));
    if (!inWindow && !textHit) continue;
    out.push({
      key: `o:${p.orderId}`, kind: 'sale', orderId: p.orderId, orderNumber: p.orderNumber, platform: p.platform, day: p.paidDay, item: p.itemDescription,
      cents: p.payOpenCents ?? p.openCents, tags: [], body: { action: 'link', orderId: p.orderId },
    });
  }
  // A direct sale nobody has marked paid: linking marks it paid at its sale price (linkSalePayment), so only those it would take.
  const direct = await prisma.order.findMany({
    where: {
      userId, cancelled: false, salePrice: { gt: 0 }, bgPaidAmount: null,
      AND: [{ OR: [{ paidBy: { not: null } }, { bfmrStatus: null, bgExpectedPayout: null }] }, named ? { OR: [{ orderDate: { gte: lo, lte: hi } }, named] } : { orderDate: { gte: lo, lte: hi } }],
    },
    include: { _count: { select: { giftCards: true } } }, orderBy: { orderDate: 'desc' }, take: MAX_ROWS,
  });
  for (const o of direct) {
    if (waiting.has(o.id) || withReturns.has(o.id) || (!o.paidBy && isGiftCardOrder({ platform: o.platform, giftCards: new Array(o._count.giftCards) }))) continue;
    out.push({
      key: `o:${o.id}`, kind: 'sale', orderId: o.id, orderNumber: o.orderNumber, platform: o.platform, day: orderDayOf(o.orderDate), item: o.itemDescription,
      cents: cents(o.salePrice!), tags: ['marks it paid'], body: { action: 'link', orderId: o.id },
    });
  }
  return out;
}

/** The ranked choices for an open row (none for a linked or zero row), filtered by the typed text. */
export async function linkCandidatesFor(userId: number, txnId: number, q = ''): Promise<LinkCandidate[] | null> {
  const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, userId }, include: { account: { select: { creditCardId: true } } } });
  if (!t) return null;
  if (t.amountCents === 0 || (t.matchStatus !== 'unmatched' && t.matchStatus !== 'suggested')) return [];
  const query = q.slice(0, 100);
  const cs = t.amountCents < 0 ? await chargeCandidates(userId, t, query) : await creditCandidates(userId, t, query);
  return rankCandidates(cs, { cents: Math.abs(t.amountCents), day: t.postedDate }, query);
}
