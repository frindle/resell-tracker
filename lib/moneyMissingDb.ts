import { getSetting, prisma } from '@/lib/db';
import { getOwnerUserId } from '@/lib/owner';
import { mineUserWhere } from '@/lib/digestScope';
import { loadDeliveryVsReceived } from '@/lib/deliveryVsReceivedDb';
import { loadShortCounts } from '@/lib/timeSensitiveDb';
import { loadDeliveredAt, commitmentCarrierDelivery } from '@/lib/bgCommitmentDelivery';
import { acceptedOrderIds, openAfterDispute, withDisputes } from '@/lib/bgDisputes';
import { loadDisputes } from '@/lib/bgDisputesRun';
import { withRequested, type RequestedByOrder } from '@/lib/bgPaymentLedger';
import { bgPayoutTiers } from '@/lib/bgPayoutTiers';
import { paymentCheck } from '@/lib/bgPriorityWatch';
import { loadOpenOrderShortfalls } from '@/lib/books/bank/payouts';
import { openFindings } from '@/lib/books/bank/auditLoad';
import { CANCEL_REFUND_WAIT_DAYS } from '@/lib/books/bank/cancelRefund';
import { clearedByOrder } from '@/lib/books/payoutReview';
import { parseCashbackNote } from '@/lib/books/bankPostings';
import { CASHBACK_GRACE_DAY, dayDiff } from '@/lib/books/match';
import { orderDay } from '@/lib/formatOrderDate';
import { committedValue } from '@/lib/commitmentUnits';
import { loadCommitmentUnits } from '@/lib/commitmentUnitsDb';
import { unitLinks } from '@/lib/groupChecks';
import { la } from '@/lib/laDay';
import { keptCashback } from '@/lib/orderPnl';
import { moneyMissing, type CancelledCharge, type GroupShort, type MoneyItem, type MoneyOrder, type RewardShort } from '@/lib/moneyMissing';

// Loads one user's orders and the results of the existing checks, and hands them to lib/moneyMissing.ts. Reads only: the page, the
// report and the alert run all start here, and only the alert run writes (lib/moneyAlerts.ts).

/** A card month is judged this long after its credits could last post. */
const REWARD_WAIT_DAYS = 30;
/** Amex offers post on Amex's own schedule; two months is past it. */
const OFFER_WAIT_DAYS = 60;
const CHUNK = 500; // SQLite takes a limited number of ids per query
const cents = (n: number) => Math.round(n * 100);
const noon = (day: string) => new Date(`${day}T12:00:00Z`);

export type MoneyLoad = { items: MoneyItem[]; /** Checks that errored: their items are missing from the list, not resolved. */ failed: string[] };

/** The user's own orders; the owner's list also has the untagged ones, as the daily digest does (lib/digestScope.ts). */
async function scopeOf(userId: number) {
  return (await getOwnerUserId()) === userId ? mineUserWhere(userId) : { userId };
}

async function loadOrders(userId: number) {
  return prisma.order.findMany({
    where: { AND: [await scopeOf(userId), { ignoredByRule: false, blockedAddressPattern: null, darkbloomCategory: null }] },
    select: {
      id: true, orderNumber: true, platform: true, buyerId: true, buyer: { select: { name: true } }, orderDate: true, shippedAt: true, cost: true, shippingCost: true, insuranceCost: true, returnedCost: true,
      salePrice: true, salePriceSynced: true, bgExpectedPayout: true, bgPaidAmount: true, bgClaimPaidAmount: true, bgClaimId: true, bgShortPaid: true, bgPaidAt: true, bgCredited: true,
      bfmrStatus: true, bfmrReceived: true, buyerMismatch: true, overdueAt: true, lost: true, locked: true, cancelled: true, trackingNumbers: true, trackingSubmittedToBg: true,
      blockedAddressPattern: true, paidBy: true, portalCashback: true, cardId: true, cashbackAmount: true, amexOfferDollars: true, noRushBonusPercent: true, delayedShipping: true,
      card: { select: { id: true, rewardsRate: true, excludeShippingFromCashback: true, rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } } } },
      returns: { select: { id: true, status: true, quantity: true, refundAmount: true, requestedAt: true, refundedAt: true, createdAt: true } },
      commitmentLinks: { select: { quantity: true } }, bfmrLinks: { select: { quantity: true, reservation: { select: { status: true, dealId: true, retailPrice: true } } } }, bigSkyLinks: { select: { quantity: true } },
      giftCards: { select: { ccSubmittedAt: true, ccPurchasePrice: true, ccPaymentDueAt: true } },
    },
  });
}
type Row = Awaited<ReturnType<typeof loadOrders>>[number];

/** Commitments BuyingGroup pays below the tier the delivery earned (lib/bgPriorityWatch.ts), each with what is still owed on it. */
async function loadTierShorts(userId: number, now: Date): Promise<GroupShort[]> {
  const rows = await prisma.buyingGroupCommitment.findMany({
    where: { userId, orderLinks: { some: {} } },
    select: { id: true, commission: true, count: true, fulfilledAt: true, raw: true, orderLinks: { select: { quantity: true, orderId: true, order: { select: { id: true, trackingNumbers: true, bgPaidAt: true, salePrice: true } } } } },
  });
  const tiered = rows.filter(r => bgPayoutTiers(r.raw).length > 0);
  const deliveredAt = new Map<string, Date>();
  for (let i = 0; i < tiered.length; i += CHUNK) for (const [k, v] of await loadDeliveredAt(userId, tiered.slice(i, i + CHUNK))) deliveredAt.set(k, v);
  // BG accepted a price dispute and the order carries the corrected price: what is left of it is on the order, not the commitment.
  const accepted = acceptedOrderIds(await loadDisputes(userId));
  const units = await loadCommitmentUnits([...accepted]);
  const corrected = (o: { id: number; salePrice: number | null }) =>
    accepted.has(o.id) && (o.salePrice ?? 0) > committedValue(o.id, units.links, units.counts, units.unitPrice) + 0.01;
  return tiered.flatMap(r => {
    if (r.orderLinks.every(l => corrected(l.order))) return [];
    const c = paymentCheck({
      tiers: bgPayoutTiers(r.raw), commission: r.commission, units: Math.min(r.orderLinks.reduce((n, l) => n + l.quantity, 0), r.count),
      carrierDeliveredAt: commitmentCarrierDelivery(r, deliveredAt), fulfilledAt: r.fulfilledAt, links: r.orderLinks.map(l => ({ quantity: l.quantity, paidAt: l.order.bgPaidAt })), now,
    });
    if (!c || c.state !== 'below_tier' || !c.issue) return []; // unpaid ones are in the list by order
    const paidAt = r.orderLinks.map(l => l.order.bgPaidAt).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    return [{ orderIds: r.orderLinks.map(l => l.orderId), key: `tier:${r.id}`, amountCents: cents(c.owed), detail: `Paid below the ${c.tier.label} tier its delivery earned.`, since: paidAt }];
  });
}

/**
 * Card rewards the bank shows as short. Only judged where there is something to judge by: a card on which reward credits were
 * already matched, for a month that got at least one (so a card paid in points, or redeemed elsewhere, is never called short),
 * and an Amex offer on a card whose bank rows reach back past the order.
 */
function rewardShorts(rows: readonly Row[], links: readonly { txnId: number; refId: number; cb: number; ax: number }[], txnCard: ReadonlyMap<number, number>, cardNames: ReadonlyMap<number, string>, feedStart: ReadonlyMap<number, string | null>, today: string): RewardShort[] {
  const got = new Map<number, { cb: number; ax: number }>();
  for (const l of links) { const g = got.get(l.refId) ?? { cb: 0, ax: 0 }; g.cb += l.cb; g.ax += l.ax; got.set(l.refId, g); }
  const cardsWithCredits = new Set(rows.filter(o => o.cardId != null && got.has(o.id)).map(o => o.cardId!));
  // Cash back rows of card A linked to an order now on card B (its card was corrected after the link): said, never moved.
  const cardOf = new Map(rows.map(o => [o.id, o.cardId]));
  const stray = new Map<number, string[]>();
  for (const l of links) {
    const card = txnCard.get(l.txnId), on = cardOf.get(l.refId);
    if (card != null && on != null && on !== card && l.cb > 0) stray.set(card, [...(stray.get(card) ?? []), `$${(l.cb / 100).toFixed(2)} of this card's reward is linked to order ${l.refId}, which is on another card.`]);
  }
  const months = new Map<string, { cardId: number; month: string; earned: number; paid: number; short: { id: number; cents: number }[] }>();
  const out: RewardShort[] = [];
  for (const o of rows) {
    if (o.cancelled || o.cardId == null || !cardsWithCredits.has(o.cardId)) continue;
    const day = orderDay(o.orderDate), g = got.get(o.id), card = cardNames.get(o.cardId) ?? 'Card';
    if (o.cashbackAmount > 0) {
      const k = `${o.cardId}:${day.slice(0, 7)}`;
      const m = months.get(k) ?? { cardId: o.cardId, month: day.slice(0, 7), earned: 0, paid: 0, short: [] };
      const earned = cents(keptCashback(o).card), open = earned - (g?.cb ?? 0);
      m.earned += earned; m.paid += g?.cb ?? 0;
      if (open > 0) m.short.push({ id: o.id, cents: open });
      months.set(k, m);
    }
    const offer = cents(o.amexOfferDollars ?? 0), start = feedStart.get(o.cardId);
    if (offer > 0 && start && start <= day && dayDiff(day, today) >= OFFER_WAIT_DAYS && offer - (g?.ax ?? 0) > 0) {
      out.push({ key: `offer:${o.id}`, orderId: o.id, card, missingCents: offer - (g?.ax ?? 0), since: noon(day), detail: 'An Amex offer was expected on this order; its credit is not linked in the bank page.' });
    }
  }
  for (const [k, m] of months) {
    const [y, mo] = m.month.split('-').map(Number);
    const lastPost = new Date(Date.UTC(y, mo, CASHBACK_GRACE_DAY, 12)).toISOString().slice(0, 10); // day 7 of the next month
    if (m.paid <= 0 || dayDiff(lastPost, today) < REWARD_WAIT_DAYS) continue;
    const start = feedStart.get(m.cardId);
    if (!start || start > `${m.month}-01`) continue; // bank rows begin after this month did: earlier credits are not in the data
    out.push({ key: `reward:${k}`, orderId: null, card: cardNames.get(m.cardId) ?? 'Card', missingCents: m.earned - m.paid, since: noon(lastPost), detail: [`Cash back of ${m.month}: the credits linked cover part of what the orders earned.`, ...(m.short.length ? [`Not covered: ${m.short.sort((a, b) => b.cents - a.cents).slice(0, 5).map(s => `order ${s.id} $${(s.cents / 100).toFixed(2)}`).join(', ')}${m.short.length > 5 ? ` and ${m.short.length - 5} more` : ''}.`] : []), ...(stray.get(m.cardId) ?? [])].join(' ') });
  }
  return out;
}

export async function loadMoneyMissing(userId: number, now = new Date()): Promise<MoneyLoad> {
  const failed: string[] = [];
  const part = async <T>(name: string, run: () => Promise<T>, empty: T): Promise<T> => {
    try { return await run(); } catch (e) { failed.push(name); console.warn('[money-missing] %s failed: %s', name, String(e).slice(0, 160)); return empty; }
  };
  const rows = await loadOrders(userId); // without the orders there is no list: this one throws
  const today = la(now).day;
  const [shortfalls, links, audit, counts, tiers, claims, cards] = await Promise.all([
    part('deposit shortfalls', () => loadOpenOrderShortfalls(userId, now), new Map<number, number>()),
    part('bank links', () => prisma.bankMatch.findMany({ where: { userId, kind: { in: ['payout', 'payout_shortfall', 'cashback'] } }, select: { txnId: true, kind: true, refId: true, amountCents: true, note: true } }), []),
    part('bank audit', () => openFindings(userId), null),
    part('BigSky counts', () => loadShortCounts(userId, now), []),
    part('payout tiers', () => loadTierShorts(userId, now), []),
    part('claims', () => prisma.groupClaim.findMany({ where: { userId, status: 'suggested', orderId: { not: null } }, select: { orderId: true } }), []),
    part('cards', () => prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true } }), []),
  ]);

  const deposited = clearedByOrder(links);
  const cashback = links.filter(l => l.kind === 'cashback').map(l => ({ txnId: l.txnId, refId: l.refId, ...parseCashbackNote(l.note, l.amountCents) }));
  const portalPaid = new Map<number, number>();
  for (const l of cashback) if (l.portal) portalPaid.set(l.refId, (portalPaid.get(l.refId) ?? 0) + l.portal);

  const delivery = new Map<number, Awaited<ReturnType<typeof loadDeliveryVsReceived>> extends Map<number, infer V> ? V : never>();
  const need = rows.filter(o => !o.cancelled && !o.lost && !o.salePriceSynced && !((o.bgPaidAmount ?? 0) > 0));
  await part('deliveries', async () => {
    for (let i = 0; i < need.length; i += CHUNK) for (const [id, v] of await loadDeliveryVsReceived(userId, need.slice(i, i + CHUNK))) delivery.set(id, v);
  }, undefined);

  // From the bank audit: refunds with no credit, cancelled orders still charged, units a group did not count.
  const noCredit = new Set<number>(), cancelled: CancelledCharge[] = [], groupShorts: GroupShort[] = [];
  if (audit) {
    const { input, all, findings } = audit;
    const open = new Set(findings.map(f => f.key));
    const returnOrder = new Map(input.returns.map(r => [r.id, r.orderId]));
    const charged = new Map<number, number>(), refunded = new Map<number, number>(), lastDay = new Map<number, string>();
    const posted = new Map(input.txns.map(t => [t.id, t.postedDate]));
    const bump = (m: Map<number, number>, id: number, c: number) => m.set(id, (m.get(id) ?? 0) + c);
    for (const l of input.links) {
      if (l.kind === 'order_charge') { bump(charged, l.refId, l.amountCents); const d = posted.get(l.txnId) ?? ''; if (d > (lastDay.get(l.refId) ?? '')) lastDay.set(l.refId, d); }
      else if (l.kind === 'order_cancel_refund' && l.amountCents > 0) bump(refunded, l.refId, l.amountCents);
      else if (l.kind === 'order_refund' && l.amountCents > 0 && returnOrder.has(l.refId)) bump(refunded, returnOrder.get(l.refId)!, l.amountCents);
    }
    const orderById = new Map(input.orders.map(o => [o.id, o]));
    for (const f of all) {
      if (f.code === 'return_no_link') {
        const o = orderById.get(f.orderIds[0]);
        if (o?.cardId != null && input.feedStart.get(o.cardId)) for (const id of f.returnIds) noCredit.add(id); // no bank rows for the card: no data, not a miss
      } else if (f.kind === 'cancelled_charged') {
        const id = f.orderIds[0], day = lastDay.get(id);
        if (!day || orderById.get(id)?.ignoredByRule || dayDiff(day, today) < CANCEL_REFUND_WAIT_DAYS) continue;
        cancelled.push({ orderId: id, platform: orderById.get(id)?.platform ?? '', missingCents: (charged.get(id) ?? 0) - (refunded.get(id) ?? 0), lastChargeDay: noon(day), reviewed: !open.has(f.key) });
      } else if ((f.code === 'bfmr_received' || f.code === 'commitment_short') && f.severity === 'problem') {
        const short = Number(/[:,]short=(\d+)/.exec(f.fingerprint)?.[1] ?? 0);
        if (short > 0) groupShorts.push({ orderIds: f.orderIds, unitsShort: short, detail: f.reason, since: null });
      }
    }
  }
  for (const c of counts) groupShorts.push({ orderIds: [c.orderId], unitsShort: c.units ?? 1, detail: `BigSky did not count ${c.units ?? 1} unit${(c.units ?? 1) === 1 ? '' : 's'} of it.`, since: c.since });
  groupShorts.push(...tiers);

  const suggested = new Set(claims.map(c => c.orderId));
  const disputes = await part('disputes', () => loadDisputes(userId), {});
  const requested = await part('requested payments', async () => JSON.parse((await getSetting(userId, 'bg_requested'))?.value ?? '{}') as RequestedByOrder, {});
  const accepted = acceptedOrderIds(disputes);
  const orders: MoneyOrder[] = rows.map(o => {
    const v = delivery.get(o.id);
    return {
      id: o.id, orderNumber: o.orderNumber, platform: o.platform, buyerId: o.buyerId, buyerName: o.buyer?.name ?? null, orderDate: o.orderDate, shippedAt: o.shippedAt, cost: o.cost, salePrice: o.salePrice,
      salePriceSynced: o.salePriceSynced && !openAfterDispute(o, accepted), bgExpectedPayout: o.bgExpectedPayout, bgPaidAmount: o.bgPaidAmount, bgClaimPaidAmount: o.bgClaimPaidAmount, bgClaimId: o.bgClaimId, bgShortPaid: o.bgShortPaid,
      bgPaidAt: o.bgPaidAt, bgCredited: o.bgCredited, bfmrStatus: o.bfmrStatus, buyerMismatch: o.buyerMismatch, overdueAt: o.overdueAt, lost: o.lost, locked: o.locked, cancelled: o.cancelled,
      trackingNumbers: o.trackingNumbers, trackingSubmittedToBg: o.trackingSubmittedToBg, blockedAddressPattern: o.blockedAddressPattern, belowCostAlert: null, bfmrRejectedItems: null, staleOpenReturn: false,
      delivery: v ? { state: v.delivered.state, daysSinceDelivered: v.daysSinceDelivered, lateReceipt: v.lateReceipt } : null,
      paidBy: o.paidBy, returnedCost: o.returnedCost, spent: o.cost + o.shippingCost + o.insuranceCost, hasBgLink: o.commitmentLinks.length > 0,
      units: Math.max(1, [...o.commitmentLinks, ...unitLinks(o.bfmrLinks), ...o.bigSkyLinks].reduce((n, l) => n + l.quantity, 0)),
      returns: o.returns.map(r => ({ id: r.id, status: r.status, quantity: r.quantity, refundAmount: r.refundAmount, openedAt: r.requestedAt ?? r.createdAt, refundedAt: r.refundedAt, noBankCredit: noCredit.has(r.id) })),
      depositedCents: deposited.get(o.id) ?? 0,
      giftCards: o.giftCards.map(g => ({ submittedAt: g.ccSubmittedAt, soldFor: g.ccPurchasePrice, dueAt: g.ccPaymentDueAt })),
      portalCashback: o.portalCashback, portalPaidCents: portalPaid.get(o.id) ?? 0, claimSuggested: suggested.has(o.id),
    };
  });
  const accts = audit ? await part('bank accounts', () => prisma.bankAccount.findMany({ where: { userId, creditCardId: { not: null } }, select: { id: true, creditCardId: true } }), []) : [];
  const acctCard = new Map(accts.map(a => [a.id, a.creditCardId!]));
  const txnCard = new Map((audit?.input.txns ?? []).flatMap(t => (acctCard.has(t.accountId) ? [[t.id, acctCard.get(t.accountId)!] as const] : [])));
  const rewards = audit ? rewardShorts(rows, cashback, txnCard, new Map(cards.map(c => [c.id, c.name])), audit.input.feedStart, today) : [];
  return { items: withRequested(withDisputes(moneyMissing({ orders, shortfalls, cancelled, groupShorts, rewards, now }), disputes), requested), failed };
}
