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
import type { AuditInput } from '@/lib/books/bank/audit';
import { openFindings } from '@/lib/books/bank/auditLoad';
import { CANCEL_REFUND_WAIT_DAYS } from '@/lib/books/bank/cancelRefund';
import { clearedByOrder } from '@/lib/books/payoutReview';
import { parseCashbackNote } from '@/lib/books/bankPostings';
import { dayDiff, REWARD_LAG_DAYS, REWARD_SETTLE_DAYS, REWARDS_REDEMPTION } from '@/lib/books/match';
import { orderDay } from '@/lib/formatOrderDate';
import { committedValue } from '@/lib/commitmentUnits';
import { loadCommitmentUnits } from '@/lib/commitmentUnitsDb';
import { unitLinks } from '@/lib/groupChecks';
import { la } from '@/lib/laDay';
import { keptCashback } from '@/lib/orderPnl';
import { moneyMissing, type CancelledCharge, type GroupShort, type MoneyItem, type MoneyOrder, type RewardShort } from '@/lib/moneyMissing';

// Loads one user's orders and the results of the existing checks, and hands them to lib/moneyMissing.ts. Reads only: the page, the
// report and the alert run all start here, and only the alert run writes (lib/moneyAlerts.ts).

/** A reward posts within REWARD_LAG_DAYS of its charge and a partial one links REWARD_SETTLE_DAYS later: past both, it is not coming. */
const REWARD_WAIT_DAYS = REWARD_LAG_DAYS + REWARD_SETTLE_DAYS + 1;
/** Amex offers post on Amex's own schedule; two months is past it. */
const OFFER_WAIT_DAYS = 60;
const CHUNK = 500; // SQLite takes a limited number of ids per query
const cents = (n: number) => Math.round(n * 100);
const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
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
 * Card rewards the bank shows as short, per order. Judged only on a card where cash back credits were already matched (so a card
 * paid in points, or redeemed elsewhere, is never called short), once the order's last bank charge is old enough for its reward
 * to have posted. A reward credit that stays unlinked means an order has the wrong rate saved. Also an Amex offer on a card
 * whose bank rows reach back past the order.
 */
function rewardShorts(rows: readonly Row[], links: readonly { txnId: number; refId: number; cb: number; ax: number }[], input: AuditInput, txnCard: ReadonlyMap<number, number>, cardNames: ReadonlyMap<number, string>, today: string): RewardShort[] {
  const got = new Map<number, { cb: number; ax: number }>();
  for (const l of links) { const g = got.get(l.refId) ?? { cb: 0, ax: 0 }; g.cb += l.cb; g.ax += l.ax; got.set(l.refId, g); }
  const paysCash = new Set(links.flatMap(l => (l.cb > 0 && txnCard.has(l.txnId) ? [txnCard.get(l.txnId)!] : [])));
  const cardsWithCredits = new Set(rows.filter(o => o.cardId != null && got.has(o.id)).map(o => o.cardId!));
  // Cash back rows of card A linked to an order now on card B (its card was corrected after the link): said, never moved.
  const cardOf = new Map(rows.map(o => [o.id, o.cardId]));
  const stray = new Map<number, string>();
  for (const l of links) {
    const card = txnCard.get(l.txnId), on = cardOf.get(l.refId);
    if (card != null && on != null && on !== card && l.cb > 0) stray.set(card, `${stray.get(card) ?? ''} ${usd(l.cb)} of this card's reward is linked to order ${l.refId}, which is on another card.`);
  }
  const posted = new Map(input.txns.map(t => [t.id, t.postedDate]));
  const charged = new Map<number, { on: string; cents: number; n: number }>(); // order -> its charges so far
  for (const l of input.links) if (l.kind === 'order_charge') {
    const c = charged.get(l.refId) ?? { on: '', cents: 0, n: 0 }, d = posted.get(l.txnId) ?? '';
    charged.set(l.refId, { on: d > c.on ? d : c.on, cents: c.cents + l.amountCents, n: c.n + 1 });
  }
  const out: RewardShort[] = [];
  for (const o of rows) {
    if (o.cancelled || o.cardId == null) continue;
    const day = orderDay(o.orderDate), g = got.get(o.id), card = cardNames.get(o.cardId) ?? 'Card';
    const saved = cents(keptCashback(o).card), paid = g?.cb ?? 0, c = charged.get(o.id);
    // Only what was charged so far can have paid a reward; each shipment's reward is rounded to a cent.
    const earned = c ? Math.round(saved * c.cents / Math.max(cents(o.cost), c.cents, 1)) : 0;
    if (c?.on && earned > paid + c.n && paysCash.has(o.cardId) && dayDiff(c.on, today) >= REWARD_WAIT_DAYS) {
      out.push({ key: `reward:${o.id}`, orderId: o.id, card, missingCents: earned - paid, since: noon(c.on), detail: `This order has ${usd(earned)} cash back saved${earned < saved ? ' for what was charged so far' : ''}, but the card has paid ${usd(paid)} of it. Either the card paid less than promised or the saved rate is too high.${stray.get(o.cardId) ?? ''}` });
    }
    const offer = cents(o.amexOfferDollars ?? 0), start = input.feedStart.get(o.cardId);
    if (offer > 0 && cardsWithCredits.has(o.cardId) && start && start <= day && dayDiff(day, today) >= OFFER_WAIT_DAYS && offer - (g?.ax ?? 0) > 0) {
      out.push({ key: `offer:${o.id}`, orderId: o.id, card, missingCents: offer - (g?.ax ?? 0), since: noon(day), detail: 'An Amex offer was expected on this order; its credit is not linked in the bank page.' });
    }
  }
  for (const t of input.txns) {
    const card = txnCard.get(t.id);
    if (card == null || !paysCash.has(card) || t.amountCents <= 0 || t.pending || (t.matchStatus !== 'unmatched' && t.matchStatus !== 'suggested')) continue;
    if (!REWARDS_REDEMPTION.test(t.description) || dayDiff(t.postedDate, today) <= REWARD_SETTLE_DAYS) continue;
    out.push({ key: `reward-row:${t.id}`, orderId: null, card: cardNames.get(card) ?? 'Card', missingCents: null, since: noon(t.postedDate), detail: `A ${usd(t.amountCents)} card reward on ${t.postedDate} is not matched to an order. Either an order charged before it has the wrong rate saved, or several fit: pick one on the bank page.` });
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
  const rewards = audit ? rewardShorts(rows, cashback, audit.input, txnCard, new Map(cards.map(c => [c.id, c.name])), today) : [];
  return { items: withRequested(withDisputes(moneyMissing({ orders, shortfalls, cancelled, groupShorts, rewards, now }), disputes), requested), failed };
}
