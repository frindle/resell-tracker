'use client';

import { hydrateOrderCards } from '@/lib/orderCards';
import { useEffect, useMemo, useRef, useState, Suspense } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { type DateWindow, DATE_WINDOWS, windowStartDate } from '@/lib/dateWindow';
import { localDateStr } from '@/lib/overdue';
import { formatOrderDate, formatOrderDateIso } from '@/lib/formatOrderDate';
import { bgTaskBadge } from '@/lib/bgTaskBadge';
import { OPEN_RETURN_STATUSES, RETURN_STAGE_LABELS, hasOpenReturns, returnStage, leastAdvancedOpenStage } from '@/lib/returnStatus';
import { isLabelSourceKey } from '@/lib/bgTicketLabel';
import { paymentStatus } from '@/lib/paymentStatus';
import { keptCashback, orderPnl } from '@/lib/orderPnl';
import { payoutMismatch } from '@/lib/payoutMismatch';
import { displayPaymentStatus, submittedGiftCards } from '@/lib/orderDisplayStatus';
import { linkSubmissionState } from '@/lib/bfmrLinkSubmission';
import { BFMR_STATUS_RANK, BFMR_TERMINAL_STATUSES } from '@/lib/bfmr';
import { bfmrStatusPart, bfmrTrackerOutcome } from '@/lib/syncGroups';
import { ratesOn, type RateEntry } from '@/lib/cardRates';
import { storeCardMilesRate } from '@/lib/storeCard';
import { keptShare } from '@/lib/analytics';
import { AMAZON_BUTTON_COMMAND, AMAZON_BUTTON_HINT } from '@/lib/amazonSync';
import { merchantUrl } from '@/lib/merchantUrl';
import PendingLookupBadge from '@/components/PendingLookupBadge';
import type { PendingLookup } from '@/lib/pendingLookups';
import DeliveryBadge from '@/components/DeliveryBadge';
import { isNoTrackingOnly, type DeliveryDisplay } from '@/lib/deliveryVsReceived';
import { commandTarget, commandWorker } from '@/lib/commandWorker';
import { shipChipFor, orderStage } from '@/lib/shipChip';
import { summarizeBulk, type BulkItemResult } from '@/lib/bulkResult';
import BgClaimNote from '@/components/BgClaimNote';
import { orderTrackingDue } from '@/lib/bgTrackingDue';

/** The tracker's own order number (the id in /orders/<id>), typed as "1056" or "#1056". */
function matchesTrackerId(id: number, q: string): boolean {
  const t = q.trim().replace(/^#/, '');
  return /^\d+$/.test(t) && String(id) === t;
}

type Order = {
  id: number;
  platform: string;
  orderNumber: string | null;
  orderDate: string;
  itemDescription: string | null;
  cost: number;
  shippingCost: number;
  insuranceCost: number;
  returnedCost: number;
  cashbackAmount: number;
  portalCashback: number | null;
  amexOfferDollars: number | null;
  retailerReward?: number | null;
  memberReward?: number | null;
  amexOfferPoints: number | null;
  salePrice: number | null;
  salePriceSynced: boolean;
  buyer: { name: string } | null;
  card: { id: number; name: string; last4: string | null; milesProgram: string | null; basePointsPerDollar: number | null; merchantRates: { merchant: string; pointsPerDollar: number }[]; rateHistory?: RateEntry[] } | null;
  trackingNumbers: string | null;
  pendingLookup?: PendingLookup | null;
  delivery?: DeliveryDisplay | null;
  trackingSubmittedToBg: boolean;
  bgExpectedPayout: number | null;
  bgPaidAmount: number | null;
  /** Someone who pays for this order directly instead of the group: no group reservation or commitment is needed. */
  paidBy?: string | null;
  bgClaimPaidAmount?: number | null;
  bgShortPaid?: number | null;
  /** Commitment links add up to more units than their commitments hold (lib/commitmentUnits.ts). */
  commitOverLink?: { linked: number; committed: number } | null;
  notes: string | null;
  belowCostAlert?: string | null;
  sourceUrl: string | null;
  bgCredited: boolean;
  buyerMismatch: boolean;
  bfmrReceived: boolean;
  bfmrStatus: string | null;
  overdueAt: string | null;
  deliveryDeadline: string | null;
  shippedAt?: string | null;
  lost: boolean;
  locked: boolean;
  cancelled: boolean;
  bfmrRejectedItems: string | null;
  returns: { status: string; quantity: number; returnTracking?: string | null }[];
  commissions?: { amountCents: number }[]; // owed to a person for this order; they come off profit (lib/orderPnl.ts)
  bgTasks?: { status: string; effect: string | null; damaged: boolean; discount: number | null }[]; // BG accepted/damaged tasks (orders API)
  attachments?: { sourceKey: string | null }[]; // only the return-label PDFs (orders API)
  noRushBonusPercent: number | null;
  delayedShipping: boolean;
  giftCards: { value: number | null; ccSubmittedAt: string | null; ccGiftCardId: string | null; cardNumber: string | null }[];
  _count?: { attachments: number };
  commitmentLinks: { id: number; quantity: number; commitment?: { trackingDueAt: string | null; trackingLinkState: string | null; status: string } }[];
  bfmrLinks: { id: number; quantity: number; trackingNumber: string | null; reservation: { status: string | null; qty: number; trackingNumber: string | null; submittedShipments: { trackingNumber: string; qty: number }[] } | null }[];
  createdAt: string;
};

// /api/orders?withCards=1 sends each card once; put it back on its orders so every helper below reads order.card as before.
function unpackOrders(data: { orders?: Order[]; cards?: Record<number, NonNullable<Order['card']>> } | Order[]): Order[] {
  if (Array.isArray(data)) return data;
  return hydrateOrderCards(data.orders ?? [], data.cards ?? {}) as Order[];
}

/** Every order by default (no cap): search, filters, counts and totals all run here in the page. Throws with the server's reason. */
async function fetchOrders(range = 'all=1'): Promise<Order[]> {
  const res = await fetch(`/api/orders?${range}&withCards=1`);
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error ?? `HTTP ${res.status}`);
  }
  return unpackOrders(await res.json());
}

// Rows drawn at first and added each time the end of the list comes near. Only drawing is cut short: filters, counts,
// totals, select all and the CSV use the whole list.
const ROWS_PER_STEP = 100;

function estimatedMiles(o: Order): number | null {
  const baseRate = o.card ? ratesOn(o.card, o.orderDate).basePointsPerDollar : null;
  if (!baseRate && !o.card?.merchantRates.length) return null;
  // Pick the merchant rate that matches the effective % back for this
  // order. If the card has multiple rates for the same merchant
  // (e.g. Amazon Store Card at 5 / 6 / 7%), interpret them as base +
  // tier bonuses. When the order carries an Amazon No-Rush bonus we
  // captured at scrape time, pick `min(rates) + noRushBonusPercent`
  // exactly — falling back to the lowest base rate if no exact match.
  const merchantRates = o.card!.merchantRates.filter(r => r.merchant.toLowerCase() === o.platform.toLowerCase());
  let rate: number | undefined;
  if (merchantRates.length > 0) {
    const base = Math.min(...merchantRates.map(r => r.pointsPerDollar));
    const target = base + (o.noRushBonusPercent ?? 0);
    const exact = merchantRates.find(r => Math.abs(r.pointsPerDollar - target) < 0.01);
    // One merchant rate plus a No-Rush bonus (the folded store card): the rate earned is the base plus the bonus.
    rate = storeCardMilesRate(o.card, o.platform, o.noRushBonusPercent) ?? exact?.pointsPerDollar ?? base;
  } else {
    rate = baseRate ?? undefined;
  }
  if (!rate) return null;
  // A refund takes its points back: miles only on the spend that stayed spent (0 when fully refunded).
  return Math.floor((o.cost + o.shippingCost + o.insuranceCost) * rate * keptShare(o));
}

// "Tracking not uploaded": the order HAS local tracking but it has not been
// pushed to its group yet. BuyingGroup/BigSky reuse the existing
// `trackingSubmittedToBg` predicate (same as lib/autoSubmitTracking.ts and the
// old 'BG Missing Tracking' chip); BFMR counts a link as submitted when EITHER
// a real BfmrSubmittedShipment matches it (linkSubmissionState, same gate as
// components/BfmrReservationLinker.tsx) OR its reservation's BFMR-side status
// has already reached 'shipped' or beyond — the authoritative signal sync
// writes from BFMR itself. Local submission rows alone are insufficient: a
// tracking number can be submitted straight on BFMR's portal (or recorded
// against a split-shipment sibling this link doesn't exactly match), leaving
// submittedShipments empty while the reservation is already shipped/paid. A
// paid order has necessarily had its tracking uploaded, so 'paid' must never
// read "not uploaded".
function bfmrReservationSubmitted(status: string | null): boolean {
  const s = (status ?? '').toLowerCase().trim();
  if (!s || BFMR_TERMINAL_STATUSES.has(s)) return false;
  return (BFMR_STATUS_RANK[s] ?? 0) >= (BFMR_STATUS_RANK['shipped'] ?? 0);
}

function trackingNotUploaded(o: Order): boolean {
  if (o.cancelled || !o.trackingNumbers) return false;
  const name = o.buyer?.name ?? '';
  if (/buyinggroup|bigsky/i.test(name)) return !o.trackingSubmittedToBg;
  if (/bfmr/i.test(name)) {
    const links = (o.bfmrLinks ?? []).filter(l => l.reservation);
    // No linked reservation means there is nothing to upload to — the
    // 'No reservation' chip already covers that case.
    if (links.length === 0) return false;
    return !links.some(l => bfmrReservationSubmitted(l.reservation!.status) || linkSubmissionState(
      { trackingNumber: l.trackingNumber, quantity: l.quantity },
      { qty: l.reservation!.qty, remainingQty: 0, trackingNumber: l.reservation!.trackingNumber, status: l.reservation!.status ?? undefined },
      l.reservation!.submittedShipments ?? [],
    ).shipped);
  }
  return false;
}

function needsInfo(o: Order) {
  if (o.lost || o.cancelled) return false;
  return o.salePrice == null || !o.buyer || o.cost === 0 || !o.card;
}

function hasOpenReturn(o: Order) {
  return hasOpenReturns(o.returns) || (o.bfmrRejectedItems != null && (() => {
    try { const items = JSON.parse(o.bfmrRejectedItems!); return Array.isArray(items) && items.length > 0; } catch { return false; }
  })());
}

// Row-border helper — paid orders take precedence over a stale overdueAt
// so a paid order with an old payment-due date doesn't render with a red
// "Overdue" border.
function rowBorder(o: Order): string {
  if (o.salePriceSynced) return 'border-l-2 border-green-700';
  if (paymentStatus(o) === 'overdue') return 'border-l-2 border-red-600';
  return '';
}

// returnedCost is the cost basis of units that came back (see
// lib/orderReturns.ts). salePrice already excludes those units, so the cost
// side has to drop with it or a partial return reads as pure loss.
function netCost(o: Order) {
  return o.cost + o.shippingCost + o.insuranceCost - (o.returnedCost ?? 0);
}

// Same formula as the home page and the analytics totals (lib/orderPnl.ts),
// including the sent share of a Card Center order.
function profit(o: Order) {
  return orderPnl(o).profit;
}

/** A sale price, or a paid claim on an order that never sold: enough to show a P&L. */
function hasPnl(o: Order) {
  return o.salePrice != null || (o.bgClaimPaidAmount ?? 0) > 0;
}

function fmt(n: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

// Shows the effective cost basis. When units have been returned, the gross
// amount is struck through beside it so the original spend is still visible.
function CostCell({ o }: { o: Order }) {
  const gross = o.cost + o.shippingCost + o.insuranceCost;
  const net = netCost(o);
  if (Math.abs(gross - net) < 0.005) return <span className="text-gray-400">{fmt(gross)}</span>;
  return (
    <span className="text-gray-400" title={`Paid ${fmt(gross)}; ${fmt(o.returnedCost)} of that is on returned units`}>
      {fmt(net)} <span className="text-gray-600 line-through text-xs">{fmt(gross)}</span>
    </span>
  );
}

const PLATFORMS = ['All', 'Amazon', 'Walmart', 'Other'];
type StatusFilter = 'all' | 'needs_info' | 'complete' | 'overdue' | 'paid' | 'partial' | 'pending' | 'returns';
// Status values that have a visible filter button. Persisted/URL values
// outside this set (e.g. the removed 'complete' tab) are dropped on load so
// they can't apply an invisible filter no button can show or clear.
const BUTTON_STATUSES: StatusFilter[] = ['needs_info', 'overdue', 'paid', 'partial', 'pending', 'returns'];
type SortKey = 'date' | 'buyer' | 'profit' | 'cost' | 'sale';
type SortDir = 'asc' | 'desc';

function SortHeader({
  label, col, sortBy, sortDir, onSort, align = 'left', className = '',
}: {
  label: string; col: SortKey; sortBy: SortKey; sortDir: SortDir; onSort: (col: SortKey) => void; align?: 'left' | 'right' | 'center'; className?: string;
}) {
  const active = sortBy === col;
  const arrow = active ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
  return (
    <th
      className={`px-4 py-2 text-${align} cursor-pointer select-none hover:text-white transition-colors ${active ? 'text-white' : 'text-gray-400'} ${className}`}
      onClick={() => onSort(col)}
    >
      {label}{arrow}
    </th>
  );
}

// Status + warning badges shared by the desktop table rows and the mobile
// cards, so the two layouts can't drift apart.
/** Paid, processed or lost: the group already has the item, so its delivery is old news. */
function pastDelivery(o: Order): boolean {
  const ps = paymentStatus(o);
  if (ps === 'paid' || ps === 'short' || ps === 'partial' || ps === 'lost' || ps === 'returned' || displayPaymentStatus(ps, o) === 'processed') return true;
  if (o.bfmrStatus === 'processed' || (o.bgCredited && !o.salePriceSynced)) return true;
  // BFMR's own "Received" badge already says it.
  if (o.bfmrStatus === 'received' || o.bfmrStatus === 'pkg_received' || o.bfmrStatus === 'pkg received' || (o.bfmrReceived && !o.bfmrStatus)) return true;
  const res =(o.bfmrLinks ?? []).map(l => (l.reservation?.status ?? '').toLowerCase()).filter(Boolean);
  return res.length > 0 && res.every(s => s === 'processed' || s === 'paid' || s === 'payment_sent' || s === 'complete' || s === 'completed');
}

const CHIP_TONE: Record<'normal' | 'near' | 'overdue' | 'neutral' | 'alert', string> = {
  normal: 'bg-gray-800 text-gray-300',
  near: 'bg-red-900/50 text-red-300',
  overdue: 'bg-red-900/50 text-red-300',
  neutral: 'bg-gray-800 text-gray-400',
  alert: 'bg-amber-900/50 text-amber-300',
};

/** The group shows the order received: BFMR flag / status, or the group's own receipt (BG fulfilled, BigSky scans). */
function groupReceived(o: Order): boolean {
  const s = o.bfmrStatus;
  return o.delivery?.receivedOk === true || s === 'received' || s === 'pkg_received' || s === 'pkg received' || (o.bfmrReceived && !s);
}

function StatusBadges({ o }: { o: Order }) {
  const hasTracking = !!o.trackingNumbers || (o.bfmrLinks ?? []).some(l => l.trackingNumber != null);
  const stage = orderStage({
    cancelled: o.cancelled,
    processed: o.bfmrStatus === 'processed' || (o.bgCredited && !o.salePriceSynced) || ['paid', 'short', 'partial'].includes(paymentStatus(o)),
    received: groupReceived(o),
    delivered: o.delivery?.deliveredOk === true,
    notReceived: o.delivery?.receivedOk === false,
    hasTracking,
    shippedSignal: !!o.shippedAt,
  });
  if (stage === 'cancelled_delivered') return (
    <div className="flex flex-col gap-0.5 items-center">
      <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-gray-800 text-gray-400">Cancelled</span>
      <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium text-center bg-amber-900/50 text-amber-300" title="This order is cancelled but it was delivered or the group has it">Delivered anyway</span>
    </div>
  );
  if (o.cancelled) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-gray-800 text-gray-400">Cancelled</span>;
  // One status tag per row: until the group has the item the delivery badge is the status, so a plain "Pending" is dropped.
  // Paid, processed, lost and the like: the group has the item, so a Ships By date is old news (the backfill skips them too).
  const chip = pastDelivery(o) ? null : shipChipFor({
    group: showNoTracking(o) && !pastDelivery(o),
    hasTracking,
    stage,
    shippedAt: o.shippedAt,
    deliveryDeadline: o.deliveryDeadline,
    orderDate: o.orderDate,
    expectedLate: o.delivery?.expected?.late === true,
  });
  // For a group order the chip below (Pending shipment / Shipped, no tracking # / Ships By) stands in for the old red "No tracking".
  const groupChip = chip != null && showNoTracking(o) && !pastDelivery(o);
  // One tag only: when the chip speaks (Pending shipment / Shipped, no tracking # / Ships By), the gray "No tracking" delivery tag is dropped.
  const showDelivery = !pastDelivery(o) && o.delivery != null && !(groupChip && isNoTrackingOnly(o.delivery));
  return (
    <div className="flex flex-col gap-0.5 items-center">
      {(() => {
        const ps = paymentStatus(o);
        if (ps === 'lost') return <><span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-gray-800 text-gray-400">Lost</span><BgClaimNote orderId={o.id} /></>;
        // Fully returned: the return badge below is the status (open return or Refunded); a plain tag only when it shows nothing.
        if (ps === 'returned') return (o.returns ?? []).some(r => r.status === 'refunded' || OPEN_RETURN_STATUSES.includes(r.status))
          ? null
          : <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-gray-800 text-gray-400">Returned</span>;
        if (ps === 'paid') return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-green-900/50 text-green-300">Paid</span>;
        if (ps === 'short') return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-amber-900/50 text-amber-300" title="BG paid in full but under the expected payout">Paid · short {fmt(o.bgShortPaid ?? 0)}</span>;
        if (ps === 'partial') return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-blue-900/50 text-blue-300">Partial {(o.bgPaidAmount ?? 0) + (o.bgClaimPaidAmount ?? 0) > 0 ? fmt((o.bgPaidAmount ?? 0) + (o.bgClaimPaidAmount ?? 0)) : ''}</span>;
        // Reservation-derived processed state: when an order's BFMR
        // items are mixed, show "Partial N/M" instead of prematurely
        // reading Processed. Only when we have linked reservations.
        const resStatuses = (o.bfmrLinks ?? []).map(l => (l.reservation?.status ?? '').toLowerCase()).filter(Boolean);
        if (resStatuses.length > 0) {
          const isProc = (s: string) => s === 'processed' || s === 'paid' || s === 'payment_sent' || s === 'complete' || s === 'completed';
          const procCount = resStatuses.filter(isProc).length;
          if (procCount === resStatuses.length && !o.salePriceSynced) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-blue-900/50 text-blue-300">Processed</span>;
          if (procCount > 0 && procCount < resStatuses.length) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-amber-900/50 text-amber-300" title={`${procCount} of ${resStatuses.length} items processed`}>Partial {procCount}/{resStatuses.length}</span>;
        }
        if (o.bfmrStatus === 'processed' || (o.bgCredited && !o.salePriceSynced)) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-blue-900/50 text-blue-300">Processed</span>;
        if (o.bfmrStatus === 'received' || o.bfmrStatus === 'pkg_received' || o.bfmrStatus === 'pkg received' || (o.bfmrReceived && !o.bfmrStatus)) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-orange-900/50 text-orange-300">Received</span>;
        // overdueAt has two distinct sources: a real missed payment schedule
        // (BG receipt / CC scheduled payment — always has a salePrice by
        // then), and a 14-day-stale "no sale price ever recorded" heuristic
        // (lib/bgSync.ts) that only ever fires when salePrice is null. Label
        // the latter "Stale" — "Overdue" implies a due date was missed, and
        // there isn't one for an order that was never priced.
        if (ps === 'overdue') {
          if (o.salePrice == null) return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-amber-900/50 text-amber-300" title="No sale price recorded 14+ days after order">Stale</span>;
          return <><span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-red-900/50 text-red-300">Overdue</span><BgClaimNote orderId={o.id} /></>;
        }
        // Every gift card submitted to CardCenter: derived "Processed" (see
        // lib/orderDisplayStatus.ts). Same badge as the other Processed
        // states; the underlying payment status stays 'pending'.
        if (displayPaymentStatus(ps, o) === 'processed') return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-blue-900/50 text-blue-300" title="All gift cards submitted to CardCenter">Processed</span>;
        if (displayPaymentStatus(ps, o) === 'partially_processed') {
          const n = submittedGiftCards(o.giftCards), m = (o.giftCards ?? []).length;
          return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium text-center leading-tight bg-amber-900/50 text-amber-300" title={`${n} of ${m} gift cards submitted to CardCenter`}>Partially processed {n}/{m}</span>;
        }
        if (ps === 'pending') return showDelivery || chip ? null : <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-yellow-900/50 text-yellow-300">Pending</span>;
        return <span className="text-gray-600 text-xs">—</span>;
      })()}
      <PendingLookupBadge p={o.pendingLookup} form="short" />
      {showDelivery && <DeliveryBadge d={o.delivery} form="short" />}
      {o.bfmrRejectedItems && (() => {
        const items = JSON.parse(o.bfmrRejectedItems) as { name: string; reason: string }[];
        if (!items.length) return null;
        return <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-red-900/50 text-red-300" title={items.map(i => `${i.name}: ${i.reason}`).join('\n')}>⚠ {items.length} Rejected</span>;
      })()}
      {chip && (
        <span
          className={`inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap ${CHIP_TONE[chip.tone]}`}
          title={chip.title}
        >
          {chip.label}
        </span>
      )}
      {(() => {
        const open = (o.returns ?? []).filter(r => OPEN_RETURN_STATUSES.includes(r.status));
        const openUnits = open.reduce((s, r) => s + r.quantity, 0);
        const hasLabelPdf = (o.attachments ?? []).some(a => isLabelSourceKey(a.sourceKey));
        const stageOf = (r: { status: string; returnTracking?: string | null }) => returnStage(r, { hasLabelPdf });
        const lead = leastAdvancedOpenStage(open.map(stageOf));
        if (openUnits > 0 && lead) return (
          <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-orange-900/50 text-orange-300"
            title={open.map(r => `${r.quantity} × ${RETURN_STAGE_LABELS[stageOf(r)]}`).join('\n')}>
            {RETURN_STAGE_LABELS[lead]} · {openUnits} unit{openUnits === 1 ? '' : 's'}
          </span>
        );
        if ((o.returns ?? []).some(r => r.status === 'refunded')) return (
          <span className="inline-flex items-center justify-center px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap bg-green-900/40 text-green-400">
            Refunded
          </span>
        );
        return null;
      })()}
      {(() => {
        const bg = bgTaskBadge(o.bgTasks ?? []);
        if (!bg) return null;
        return (
          // One line on the cards; at md+ (the table, Status column 110px) the parts stack so the badge stays inside its cell
          // instead of spilling over Group and Cost.
          <span className={`inline-flex flex-wrap md:flex-col items-center justify-center max-w-full px-2 py-0.5 rounded text-xs font-medium leading-tight text-center ${bg.issue ? 'bg-amber-900/40 text-amber-300' : 'bg-sky-900/40 text-sky-300'}`} title={bg.title}>
            {bg.parts.map((part, i) => (
              <span key={i} className="break-words">{i > 0 && <span className="md:hidden">&nbsp;·&nbsp;</span>}{part}</span>
            ))}
          </span>
        );
      })()}
    </div>
  );
}

// "No tracking" sits with the delivery status in the Status column (StatusBadges), not under the buyer.
function showNoTracking(o: Order): boolean {
  return !!o.buyer?.name && !o.cancelled && !o.salePriceSynced && /buyinggroup|bigsky|bfmr/i.test(o.buyer.name)
    && !o.trackingNumbers && !(/bfmr/i.test(o.buyer.name) && (o.bfmrLinks ?? []).some(l => l.trackingNumber != null));
}

// The warning chips shown under the buyer name (missing tracking, unlinked
// commitments, …) — shared by table and mobile cards.
function GroupWarningChips({ o }: { o: Order }) {
  if (!o.buyer?.name) return null;
  return (
    <>
      {o.belowCostAlert && !o.cancelled && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-red-900/50 text-red-300 w-fit" title={o.belowCostAlert}>
          ⚠ Below cost
        </span>
      )}
      {trackingNotUploaded(o) && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-orange-900/50 text-orange-300 w-fit" title="Local tracking exists but has not been submitted to the buying group yet">
          Tracking not uploaded
        </span>
      )}
      {!o.cancelled && !o.bgCredited && !o.salePriceSynced && /buyinggroup/i.test(o.buyer.name) && (() => {
        const t = orderTrackingDue(o.commitmentLinks, o.trackingSubmittedToBg);
        if (!t) return null;
        return (
          <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium w-fit ${t.urgent ? 'bg-red-900/50 text-red-300' : 'bg-gray-800 text-gray-300'}`} title={t.detail}>
            {t.label}{t.linked ? ' · linked' : ''}
          </span>
        );
      })()}
      {/* Once BG has processed (credited) the order its receipt is the payout
          record, so a missing commitment link no longer matters (order 952). */}
      {/* Same once BG has paid anything: the payment is the record, the unit count no longer matters. */}
      {!o.cancelled && o.commitOverLink && !['paid', 'short', 'partial'].includes(paymentStatus(o)) && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-amber-900/50 text-amber-300 w-fit" title="The commitment links hold more units than the commitments do; only the committed units count toward the expected payout. Fix the links.">
          {o.commitOverLink.linked} units, {o.commitOverLink.committed} committed
        </span>
      )}
      {!o.cancelled && !o.paidBy && o.commitmentLinks.length === 0 && !o.salePriceSynced && !o.bgCredited && /buyinggroup/i.test(o.buyer.name) && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-yellow-900/50 text-yellow-300 w-fit" title="Not linked to a BG commitment">
          No commitment
        </span>
      )}
      {/* Suppress when bfmrStatus is set — that means the order came from
          BFMR's sync (so a reservation obviously exists), and the only thing
          missing is the local link row, fixable on the order detail page. */}
      {!o.cancelled && !o.paidBy && (o.bfmrLinks ?? []).length === 0 && !o.bfmrStatus && !o.salePriceSynced && /bfmr/i.test(o.buyer.name) && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-yellow-900/50 text-yellow-300 w-fit" title="Not linked to a BFMR reservation">
          No reservation
        </span>
      )}
      {o.buyerMismatch && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-purple-900/50 text-purple-300 w-fit" title="Receipt found at a different buying group than assigned">
          Wrong group
        </span>
      )}
      {/* CardCenter wants the Costco receipt and the card photo(s): at least two images. Once paid, nothing is left to send. */}
      {!o.cancelled && paymentStatus(o) !== 'paid' && paymentStatus(o) !== 'returned' && /costco/i.test(o.platform) && /card\s*center/i.test(o.buyer?.name ?? '') && o._count != null && o._count.attachments < 2 && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-red-900/50 text-red-300 w-fit" title={`CardCenter Costco order has ${o._count.attachments} image${o._count.attachments === 1 ? '' : 's'}; needs at least 2`}>
          Needs photos ({o._count.attachments}/2)
        </span>
      )}
    </>
  );
}

function OrdersPageInner() {
  const searchParams = useSearchParams();
  const router = useRouter();

  function loadPref<T>(key: string, fallback: T): T {
    try { const v = localStorage.getItem(`orders_${key}`); return v != null ? JSON.parse(v) as T : fallback; } catch { return fallback; }
  }
  function savePref(key: string, value: unknown) {
    try { localStorage.setItem(`orders_${key}`, JSON.stringify(value)); } catch {}
  }

  const [orders, setOrders] = useState<Order[]>([]);
  // The newest orders, drawn while the full list is on its way. No count, total, select all or CSV reads them.
  const [firstRows, setFirstRows] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [shownRows, setShownRows] = useState(ROWS_PER_STEP);
  const listEnd = useRef<HTMLDivElement>(null);
  const [platform, setPlatform] = useState(() => loadPref('platform', 'All'));
  // Multi-select status filter. Empty array == "All" (show everything).
  // The 'all' StatusFilter literal value is special — picking it clears
  // the set. Persisted as comma-joined string for URL/localStorage compat.
  const [statuses, setStatuses] = useState<StatusFilter[]>(() => {
    const raw = searchParams.get('status') ?? loadPref<string>('status', 'all');
    if (!raw || raw === 'all') return [];
    return raw.split(',').filter(s => (BUTTON_STATUSES as string[]).includes(s)) as StatusFilter[];
  });
  const toggleStatus = (s: StatusFilter) => {
    if (s === 'all') { setStatuses([]); return; }
    setStatuses(prev => prev.includes(s) ? prev.filter(x => x !== s) : [...prev, s]);
  };
  const statusActive = (s: StatusFilter) => statuses.includes(s);
  const isAllSelected = statuses.length === 0;
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState(() => loadPref('group', 'All'));
  const [sortBy, setSortBy] = useState<SortKey>(() => loadPref<SortKey>('sortBy', 'date'));
  const [sortDir, setSortDir] = useState<SortDir>(() => loadPref<SortDir>('sortDir', 'desc'));
  const [dateWindow, setDateWindow] = useState<DateWindow>(() => loadPref<DateWindow>('dateWindow', 'all'));
  // Cancelled orders are hidden unless asked for; a search still finds them.
  const [hideCancelled, setHideCancelled] = useState<boolean>(() => loadPref<boolean>('hideCancelled', true));
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const [locking, setLocking] = useState(false);
  const [markingPaid, setMarkingPaid] = useState(false);
  const [submittingTracking, setSubmittingTracking] = useState(false);
  const [trackingMsg, setTrackingMsg] = useState('');
  const [resyncing, setResyncing] = useState(false);
  const [resyncMsg, setResyncMsg] = useState('');
  const [bulkMsg, setBulkMsg] = useState('');
  // True when the sidecar's BFMR sync failed with a "log in again" result;
  // the status line then also shows the connect-to-sidecar link.
  const [resyncNeedsLogin, setResyncNeedsLogin] = useState(false);
  const [syncingPlatform, setSyncingPlatform] = useState<string | null>(null);
  const [syncPlatformMsg, setSyncPlatformMsg] = useState('');
  const [changedIds, setChangedIds] = useState<Set<number>>(new Set());
  const [sidecarNeedsSetup, setSidecarNeedsSetup] = useState(false);
  const [sidecarInfo, setSidecarInfo] = useState<{ ip?: string; port: number; novncPort?: number; novncUrl?: string; novncPath?: string } | null>(null);

  useEffect(() => {
    fetch('/api/settings').then(r => r.json()).then((s: Record<string, string>) => {
      setSidecarNeedsSetup(s.vnc_password_set !== 'true');
    }).catch(() => {});
    fetch('/api/sidecar/info').then(r => r.json()).then(setSidecarInfo).catch(() => {});
  }, []);

  useEffect(() => { savePref('platform', platform); }, [platform]);
  useEffect(() => {
    const s = statuses.length === 0 ? 'all' : statuses.join(',');
    savePref('status', s);
    // Keep the URL's ?status= param in sync with the applied filter. The param
    // is the authoritative init source (homepage deep-links rely on it), so if
    // it isn't updated when the user toggles filters it goes stale and, via the
    // `?? loadPref` precedence above, silently re-applies the old filter on the
    // next refresh even though state/localStorage say otherwise.
    const params = new URLSearchParams(searchParams.toString());
    if (s === 'all') params.delete('status'); else params.set('status', s);
    const qs = params.toString();
    router.replace(qs ? `/orders?${qs}` : '/orders', { scroll: false });
  }, [statuses]);
  useEffect(() => { savePref('group', groupFilter); }, [groupFilter]);
  useEffect(() => { savePref('sortBy', sortBy); }, [sortBy]);
  useEffect(() => { savePref('sortDir', sortDir); }, [sortDir]);
  useEffect(() => { savePref('dateWindow', dateWindow); }, [dateWindow]);
  useEffect(() => { savePref('hideCancelled', hideCancelled); }, [hideCancelled]);

  async function loadOrders() {
    // One after the other: the server reads one list at a time, so side by side the short one waits for the long one.
    if (sortBy === 'date' && sortDir === 'desc') {
      await fetchOrders(`limit=${ROWS_PER_STEP}`).then(setFirstRows).catch(() => {}); // the full request reports it
    }
    try {
      setOrders(await fetchOrders());
      setLoadError('');
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    }
    setFirstRows([]);
    setLoading(false);
  }
  useEffect(() => { void loadOrders(); }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, not on each sort

  useEffect(() => { setSelected(new Set()); }, [platform, statuses, search, groupFilter, sortBy, hideCancelled, dateWindow]);
  useEffect(() => { setShownRows(ROWS_PER_STEP); }, [platform, statuses, search, groupFilter, sortBy, sortDir, hideCancelled, dateWindow]);

  function handleSort(col: SortKey) {
    if (sortBy === col) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(col);
      setSortDir(col === 'date' ? 'desc' : 'asc');
    }
  }

  const groups = useMemo(() => ['All', ...Array.from(new Set(orders.map(o => o.buyer?.name ?? '').filter(Boolean))).sort()], [orders]);

  const preview = firstRows.length > 0 && orders.length === 0;
  // Badge counts reflect current date/platform/group/search filters but not the status filter
  const forBadges = useMemo(() => {
    const windowStart = windowStartDate(dateWindow);
    return (preview ? firstRows : orders).filter(o => {
      if (hideCancelled && o.cancelled && !search) return false;
      if (windowStart && new Date(o.orderDate) < windowStart) return false;
      if (platform === 'Other' && (o.platform === 'Amazon' || o.platform === 'Walmart')) return false;
      if (platform !== 'All' && platform !== 'Other' && o.platform !== platform) return false;
      if (groupFilter !== 'All' && o.buyer?.name !== groupFilter) return false;
      if (search) {
        const q = search.toLowerCase();
        // Also match gift card last-4 so typing e.g. "1234" surfaces orders
        // with a linked card ending in 1234. Whole-code contains too, for
        // when the user types more digits.
        const cardMatch = (o.giftCards ?? []).some(c => {
          if (!c.cardNumber) return false;
          const digits = c.cardNumber.replace(/\D/g, '');
          return c.cardNumber.toLowerCase().includes(q) || digits.slice(-4).includes(q);
        });
        const creditCardMatch = !!o.card && (
          o.card.name.toLowerCase().includes(q) ||
          (o.card.last4 ?? '').includes(q)
        );
        if (
          !o.itemDescription?.toLowerCase().includes(q) &&
          !o.buyer?.name.toLowerCase().includes(q) &&
          !o.orderNumber?.toLowerCase().includes(q) &&
          !o.trackingNumbers?.toLowerCase().includes(q) &&
          !cardMatch &&
          !creditCardMatch &&
          !matchesTrackerId(o.id, q)
        ) return false;
      }
      return true;
    });
  }, [orders, preview, firstRows, hideCancelled, search, dateWindow, platform, groupFilter]);

  const { needsInfoCount, overdueCount, paidCount, partialCount, pendingCount, returnsCount } = useMemo(() => {
    const all = preview ? [] : forBadges;
    const ps = all.map(o => paymentStatus(o));
    return {
      needsInfoCount: all.filter(needsInfo).length,
      overdueCount: ps.filter(s => s === 'overdue').length,
      paidCount: ps.filter(s => s === 'paid' || s === 'short').length,
      partialCount: ps.filter(s => s === 'partial').length,
      pendingCount: ps.filter(s => s === 'pending').length,
      returnsCount: all.filter(hasOpenReturn).length,
    };
  }, [forBadges, preview]);

  // Multi-select: order must match ANY selected status. Empty set passes.
  const filtered = useMemo(() => statuses.length === 0 ? forBadges : forBadges.filter(o => {
    const ps = paymentStatus(o);
    return statuses.some(s => {
      if (s === 'needs_info') return needsInfo(o);
      if (s === 'complete')   return !needsInfo(o);
      if (s === 'overdue')    return ps === 'overdue';
      if (s === 'paid')       return ps === 'paid' || ps === 'short';
      if (s === 'partial')    return ps === 'partial';
      if (s === 'pending')    return ps === 'pending';
      if (s === 'returns')    return hasOpenReturn(o);
      return false;
    });
  }), [forBadges, statuses]);

  const sorted = useMemo(() => [...filtered].sort((a, b) => {
    let cmp = 0;
    if (sortBy === 'buyer') {
      cmp = (a.buyer?.name ?? 'zzz').localeCompare(b.buyer?.name ?? 'zzz');
    } else if (sortBy === 'profit') {
      cmp = profit(a) - profit(b);
    } else if (sortBy === 'cost') {
      cmp = netCost(a) - netCost(b);
    } else if (sortBy === 'sale') {
      cmp = (a.salePrice ?? -Infinity) - (b.salePrice ?? -Infinity);
    } else {
      // Sort by the value the Date column actually displays (orderDate) —
      // sorting by createdAt made recently-imported rows with old order
      // dates float to the top. createdAt stays as the tiebreaker so
      // same-day orders keep a stable order. Both are ISO text, which sorts as the dates do.
      const [x, y] = a.orderDate === b.orderDate ? [a.createdAt, b.createdAt] : [a.orderDate, b.orderDate];
      cmp = x < y ? -1 : x > y ? 1 : 0;
    }
    return sortDir === 'asc' ? cmp : -cmp;
  }), [filtered, sortBy, sortDir]);
  const shown = sorted.slice(0, shownRows);

  // Draw more rows when the end of the drawn ones comes near. Runs again after each step, so a tall screen fills up.
  useEffect(() => {
    const el = listEnd.current;
    if (!el) return;
    const seen = new IntersectionObserver(hits => {
      if (hits.some(h => h.isIntersecting)) setShownRows(n => n + ROWS_PER_STEP);
    }, { rootMargin: '1500px' });
    seen.observe(el);
    return () => seen.disconnect();
  }, [shownRows, sorted]);

  const totalProfit = useMemo(() => filtered
    .filter(hasPnl)
    .reduce((s, o) => s + profit(o), 0), [filtered]);

  const outstandingValue = useMemo(() => orders
    .filter(o => paymentStatus(o) === 'pending' && o.salePrice != null)
    .reduce((s, o) => s + (o.salePrice ?? 0), 0), [orders]);

  const allSelected = sorted.length > 0 && sorted.every(o => selected.has(o.id));

  function toggleAll() {
    if (allSelected) setSelected(new Set());
    else setSelected(new Set(sorted.map(o => o.id)));
  }

  function toggleOne(id: number) {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }

  // Runs one request per id, 50 at a time (a browser refuses thousands at once), and records whether the server accepted it.
  async function bulkRequest(ids: number[], send: (id: number) => Promise<Response>): Promise<BulkItemResult[]> {
    setBulkMsg('');
    const one = async (id: number): Promise<BulkItemResult> => {
      try {
        const res = await send(id);
        if (res.ok) return { id, ok: true };
        const body = await res.json().catch(() => null);
        return { id, ok: false, reason: body?.error ?? `HTTP ${res.status}` };
      } catch (e) {
        return { id, ok: false, reason: String(e) };
      }
    };
    const out: BulkItemResult[] = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...await Promise.all(ids.slice(i, i + 50).map(one)));
    return out;
  }

  async function markSelectedPaid() {
    setMarkingPaid(true);
    const sum = summarizeBulk('Mark paid', await bulkRequest([...selected], id =>
      fetch(`/api/orders/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ salePriceSynced: true, overdueAt: null }),
      })
    ));
    const done = new Set(sum.okIds);
    setOrders(prev => prev.map(o => done.has(o.id) ? { ...o, salePriceSynced: true, overdueAt: null } : o));
    setSelected(new Set(sum.failedIds));
    setBulkMsg(sum.message);
    setMarkingPaid(false);
  }

  // Manual "package processed" — for groups that confirm receipt/processing
  // out-of-band (CC, BigSky, or a slow BFMR sync). Sets the same
  // bfmrStatus='processed' the sync would, which drives the Processed badge.
  const [markingProcessed, setMarkingProcessed] = useState(false);
  async function markSelectedProcessed() {
    setMarkingProcessed(true);
    const sum = summarizeBulk('Mark processed', await bulkRequest([...selected], id =>
      fetch(`/api/orders/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bfmrStatus: 'processed' }),
      })
    ));
    const done = new Set(sum.okIds);
    setOrders(prev => prev.map(o => done.has(o.id) ? { ...o, bfmrStatus: 'processed' } : o));
    setSelected(new Set(sum.failedIds));
    setBulkMsg(sum.message);
    setMarkingProcessed(false);
  }

  async function submitTrackingForSelected() {
    setSubmittingTracking(true);
    setTrackingMsg('');
    try {
      const res = await fetch('/api/orders/submit-tracking', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selected] }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTrackingMsg(data.error ?? 'Failed');
      } else {
        const parts: string[] = [];
        if (data.results?.buyinggroup_count) parts.push(`BG: ${data.results.buyinggroup_count}`);
        if (data.results?.bigsky_count) parts.push(`BigSky: ${data.results.bigsky_count}`);
        if (data.errors?.buyinggroup) parts.push(`BG error: ${data.errors.buyinggroup}`);
        if (data.errors?.bigsky) parts.push(`BigSky error: ${data.errors.bigsky}`);
        setTrackingMsg(parts.join(' · ') || `Submitted ${data.submitted}`);
      }
    } catch (e) {
      setTrackingMsg(String(e));
    } finally {
      setSubmittingTracking(false);
    }
  }

  async function syncPlatform(type: 'SYNC_AMAZON' | 'SYNC_WALMART' | 'SYNC_COSTCO') {
    setSyncingPlatform(type);
    setSyncPlatformMsg('');
    try {
      const res = await fetch('/api/extension/commands', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Walmart targets the headless sidecar's queue; Amazon and Costco go
        // to the browser extension (lib/commandWorker.ts). An untargeted command is
        // claimable by ANY poller: GET /api/extension/commands matches
        // targetBrowser === null against every caller, including a real
        // installed browser extension sending X-Extension-Browser:
        // chrome/firefox on a machine that happens to be logged into the
        // tracker. That let clicking Sync here open a live Amazon tab on
        // whatever computer still has the extension installed, instead of
        // running headlessly. Targeting closes that off at the source.
        body: JSON.stringify(type === 'SYNC_AMAZON' ? AMAZON_BUTTON_COMMAND : { type, targetBrowser: commandTarget(type) }),
      });
      // Pressing this queues an ExtensionCommand row: Amazon and Costco for the
      // browser extension, Walmart for the headless sidecar. Which worker took
      // it shows up in the corner indicator as `claimedBy`.
      const msg = type === 'SYNC_AMAZON' ? AMAZON_BUTTON_HINT
        : commandWorker(type) === 'extension' ? 'Queued for your browser extension, which opens Costco in a background tab. If nothing happens, the extension is not connected or Costco needs you to sign in.'
        : 'Queued — the sidecar is being kicked and will start syncing now';
      setSyncPlatformMsg(res.ok ? msg : await res.text());
    } catch (e) {
      setSyncPlatformMsg(String(e));
    } finally {
      setSyncingPlatform(null);
    }
  }

  async function resyncGroups() {
    setResyncing(true);
    setResyncNeedsLogin(false);
    setResyncMsg('Starting…');
    try {
      // BG receipt sync must run first so bgCredited is set before BFMR sync reads it.
      setResyncMsg('Syncing Groups (BG)…');
      const bgRes = await fetch('/api/buyinggroup/sync-orders', { method: 'POST' });
      // BFMR tracking submission is deliberately NOT part of resync — BFMR
      // splits multi-item orders into per-shipment rows, and matching our
      // tracking numbers to those rows by order_id alone risks assigning
      // the wrong tracking to the wrong shipment with no way to verify
      // qty/contents beforehand. Push tracking manually via the per-order
      // review UI (BfmrReservationLinker's per-link submit) instead — same reasoning as the
      // June 2026 decision to disable it from the import path
      // (see app/api/import/route.ts). The tracker-row pull below only feeds
      // the myTrackerId backfill; it never submits tracking.
      setResyncMsg('Syncing Groups (BFMR + CC + BigSky)…');
      // BFMR tracker rows come over the API (sync-reservations fetches them
      // server-side) -- see bfmrTrackerOutcome.
      const trackerApi = fetch('/api/bfmr/sync-reservations', { method: 'POST', body: JSON.stringify({ trigger: 'manual' }) })
        .then(async r => ({ ok: r.ok, body: r.ok ? await r.json().catch(() => null) : null }), () => ({ ok: false, body: null }));
      const [bfmrRes, ccRes, bsRes] = await Promise.all([
        fetch('/api/bfmr/full-sync', { method: 'POST' }),
        fetch('/api/cardcenter/sync-payments?full=1', { method: 'POST' }),
        fetch('/api/bigsky/sync-orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fetch: true }) }),
      ]);
      const parts: string[] = [];
      const tracker = bfmrTrackerOutcome(await trackerApi);
      const bfmrFull = bfmrRes.ok ? await bfmrRes.json().catch(() => ({})) : {};
      parts.push(bfmrStatusPart({ ok: bfmrRes.ok, created: bfmrFull.created, updated: bfmrFull.updated }, tracker.note));
      if (bgRes.ok) {
        const d = await bgRes.json();
        const bgParts: string[] = [];
        if (d.updated) bgParts.push(`${d.updated} updated`);
        if (d.reset) bgParts.push(`${d.reset} reset`);
        parts.push(`BG: ${bgParts.length ? bgParts.join(', ') : 'no changes'}`);
      } else {
        parts.push('BG: failed');
      }
      if (ccRes.ok) {
        const d = await ccRes.json();
        parts.push(d.updated ? `CC: ${d.updated} updated` : `CC: ${d.message ?? 'no changes'}`);
      } else {
        parts.push('CC: failed');
      }
      if (bsRes.ok) {
        const d = await bsRes.json();
        const bsParts: string[] = [];
        if (d.updated) bsParts.push(`${d.updated} updated`);
        if (d.missing) bsParts.push(`${d.missing} missing`);
        parts.push(`BS: ${bsParts.length ? bsParts.join(', ') : 'no changes'}`);
      } else {
        parts.push('BS: failed');
      }
      setResyncMsg(parts.join(' · '));
      // Reload orders and highlight changed rows (before the sidecar poll,
      // so the table refreshes as soon as the server-side syncs are done)
      const prevOrders = orders;
      const fresh = await fetchOrders().catch(e => { setLoadError(e instanceof Error ? e.message : String(e)); return null; });
      if (fresh) {
        setLoadError('');
        const changed = new Set<number>();
        const prevMap = new Map(prevOrders.map((o: Order) => [o.id, o]));
        for (const o of fresh) {
          const prev = prevMap.get(o.id);
          if (prev && (prev.salePriceSynced !== o.salePriceSynced || prev.bgPaidAmount !== o.bgPaidAmount || prev.bgCredited !== o.bgCredited || prev.overdueAt !== o.overdueAt)) {
            changed.add(o.id);
          }
        }
        setOrders(fresh);
        if (changed.size > 0) {
          setChangedIds(changed);
          setTimeout(() => setChangedIds(new Set()), 30000);
        }
      }
    } catch (e) {
      setResyncMsg(String(e));
    } finally {
      setResyncing(false);
    }
  }

  async function lockSelected() {
    if (!confirm(`Lock ${selected.size} order${selected.size !== 1 ? 's' : ''}?`)) return;
    setLocking(true);
    const sum = summarizeBulk('Lock', await bulkRequest([...selected], id =>
      fetch(`/api/orders/${id}/lock`, { method: 'POST' })
    ));
    const done = new Set(sum.okIds);
    setOrders(prev => prev.map(o => done.has(o.id) ? { ...o, locked: true } : o));
    setSelected(new Set(sum.failedIds));
    setBulkMsg(sum.message);
    setLocking(false);
  }

  async function deleteSelected() {
    if (!confirm(`Delete ${selected.size} order${selected.size !== 1 ? 's' : ''}? This cannot be undone.`)) return;
    setDeleting(true);
    let results: BulkItemResult[];
    try {
      const res = await fetch('/api/orders/batch-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [...selected] }),
      });
      const data = await res.json().catch(() => null);
      const reason = typeof data?.error === 'string' && data.error ? data.error : `HTTP ${res.status}`;
      results = res.ok && Array.isArray(data?.results)
        ? data.results
        : [...selected].map(id => ({ id, ok: false, reason }));
    } catch (e) {
      results = [...selected].map(id => ({ id, ok: false, reason: String(e) }));
    }
    const sum = summarizeBulk('Delete', results);
    const done = new Set(sum.okIds);
    setOrders(prev => prev.filter(o => !done.has(o.id)));
    setSelected(new Set(sum.failedIds));
    setBulkMsg(sum.message);
    setDeleting(false);
  }

  const sharedTh = 'cursor-pointer select-none hover:text-white transition-colors';
  // Return-to link preserves the active status filter(s) so backing out of
  // an order detail page restores the same view.
  const statusParam = statuses.length === 0 ? 'all' : statuses.join(',');
  const fromParam = encodeURIComponent(`/orders?status=${statusParam}`);

  // Exports the current view (filters + sort applied) so the user can
  // slice with the on-screen controls first, then take the CSV to a
  // spreadsheet for taxes/bookkeeping.
  function exportCsv() {
    const esc = (v: string | number | null | undefined) => {
      const s = v == null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ['Date', 'Platform', 'Order #', 'Item', 'Group', 'Status', 'Cost', 'Shipping', 'Insurance', 'Returned', 'Cashback', 'Portal Cashback', 'Costco Reward', 'Retailer Reward', 'Sale', 'P&L', 'Tracking', 'Notes'];
    const lines = [header.join(',')];
    for (const o of sorted) {
      lines.push([
        esc(formatOrderDateIso(o.orderDate)),
        esc(o.platform),
        esc(o.orderNumber),
        esc(o.itemDescription),
        esc(o.buyer?.name),
        // Matches the badge: 'processed' when every gift card is submitted.
        esc(displayPaymentStatus(paymentStatus(o), o)),
        o.cost.toFixed(2),
        o.shippingCost.toFixed(2),
        o.insuranceCost.toFixed(2),
        (o.returnedCost ?? 0).toFixed(2),
        keptCashback(o).card.toFixed(2),   // less what a return took back, like the P&L column
        keptCashback(o).portal.toFixed(2),
        (o.memberReward ?? 0).toFixed(2),
        (o.retailerReward ?? 0).toFixed(2),
        o.salePrice != null ? o.salePrice.toFixed(2) : '',
        hasPnl(o) ? profit(o).toFixed(2) : '',
        esc(o.trackingNumbers),
        esc(o.notes),
      ].join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `orders-${localDateStr()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      {sidecarNeedsSetup && (
        <div className="text-amber-400 text-sm bg-amber-950/30 border border-amber-900/50 rounded px-4 py-2 flex items-center justify-between gap-3">
          <span>Sidecar isn&apos;t set up for your account yet — you won&apos;t be able to connect for interactive logins.</span>
          <a href="/settings" className="whitespace-nowrap underline hover:text-amber-300">Set it up in Settings →</a>
        </div>
      )}
      {!sidecarNeedsSetup && sidecarInfo && (
        <a
          href={sidecarInfo.novncUrl || `/vnc/vnc.html?autoconnect=true&resize=scale`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block text-xs text-gray-500 hover:text-blue-400 underline"
        >
          Connect to sidecar (opens in browser) →
        </a>
      )}
      {/* flex-wrap: the button group drops to its own row when it doesn't
          fit next to the title (mobile, or wide P&L numbers) instead of
          painting over the text. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="space-y-2 min-w-0 flex-1 basis-72">
          <div className="flex items-baseline gap-3 whitespace-nowrap">
            <h1 className="text-2xl font-bold">Orders</h1>
            <a href="/orders/blocked" className="text-xs text-gray-500 hover:text-yellow-300" title="Address-blocked orders awaiting review">
              Blocked imports →
            </a>
          </div>
          {selected.size > 0 && (
            // Single row always; overflow-x-auto lets it scroll on
            // narrow/mobile screens instead of wrapping or overflowing
            // into the sync buttons. Submit Tracking button removed —
            // auto-submit on import covers BG + BigSky; BFMR will get
            // its own review UI separately.
            <div className="flex flex-nowrap gap-2 items-center overflow-x-auto">
              <span className="text-xs text-gray-500 whitespace-nowrap">{selected.size} selected</span>
              <button onClick={markSelectedPaid} disabled={markingPaid}
                className="bg-green-800 hover:bg-green-700 disabled:opacity-50 text-green-200 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
                {markingPaid ? 'Marking…' : `Mark ${selected.size} Paid`}
              </button>
              <button onClick={markSelectedProcessed} disabled={markingProcessed}
                title="Mark package(s) as processed by the group — same state the BFMR/BG sync sets"
                className="bg-blue-900/60 hover:bg-blue-800/60 disabled:opacity-50 text-blue-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
                {markingProcessed ? 'Marking…' : `Mark ${selected.size} Processed`}
              </button>
              <button onClick={lockSelected} disabled={locking}
                className="bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
                {locking ? 'Locking…' : `Lock ${selected.size}`}
              </button>
              <button onClick={deleteSelected} disabled={deleting}
                className="bg-red-900/60 hover:bg-red-900 disabled:opacity-50 text-red-400 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
                {deleting ? 'Deleting…' : `Delete ${selected.size}`}
              </button>
            </div>
          )}
        </div>
        {/* flex-nowrap + shrink-0: every action button (sync + the rest)
            stays on ONE line. On a narrow viewport it scrolls horizontally
            (same pattern as the bulk-select row above) instead of wrapping
            into a ragged block or a second row. */}
        <div className="flex flex-nowrap gap-2 items-center justify-end shrink-0 overflow-x-auto max-w-full">
          {(['SYNC_AMAZON', 'SYNC_WALMART', 'SYNC_COSTCO'] as const).map(type => {
            const label = type === 'SYNC_AMAZON' ? 'Amazon' : type === 'SYNC_WALMART' ? 'Walmart' : 'Costco';
            return (
              // Labels stay constant while syncing (feedback goes to the
              // status line below) so button widths — and the whole header
              // layout — never shift mid-sync.
              <button key={type} onClick={() => syncPlatform(type)} disabled={syncingPlatform !== null}
                className="bg-gray-800 hover:bg-gray-700 disabled:opacity-50 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
                Sync {label}
              </button>
            );
          })}
          <button onClick={resyncGroups} disabled={resyncing}
            className="bg-gray-800 hover:bg-gray-700 disabled:opacity-50 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            Resync Groups
          </button>
          <button onClick={exportCsv} disabled={preview || sorted.length === 0}
            title="Download the current view (filters + sort applied) as CSV"
            className="bg-gray-800 hover:bg-gray-700 disabled:opacity-50 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            Export CSV
          </button>
          <Link href="/import" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            Import
          </Link>
          <Link href="/orders/bulk-upload" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            Bulk Upload
          </Link>
          <Link href="/orders/sort-assign" className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            Sort &amp; Assign
          </Link>
          <Link href="/orders/new" className="bg-blue-600 hover:bg-blue-500 text-white text-sm px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            + New Order
          </Link>
        </div>
      </div>
      {/* Stats on their own full-width row below the header/buttons so the
          amounts never scroll or get squeezed by the sync buttons; wraps
          naturally if it ever outgrows the row. */}
      <p className="text-gray-400 text-sm -mt-4">
        {loading ? 'Loading orders…' : loadError && orders.length === 0 ? 'Orders not loaded' : <>{filtered.length} orders</>}
        {!preview && filtered.some(hasPnl) && (
          <> · P&L: <span className={totalProfit >= 0 ? 'text-green-400' : 'text-red-400'}>{fmt(totalProfit)}</span></>
        )}
        {outstandingValue > 0 && (
          <> · Outstanding: <span className="text-yellow-400">{fmt(outstandingValue)}</span></>
        )}
      </p>
      <div className="text-right -mt-4 min-h-[1rem]">
        {(syncPlatformMsg || resyncMsg || bulkMsg) && (
          <span className="text-xs text-gray-500">{syncPlatformMsg || resyncMsg || bulkMsg}</span>
        )}
        {!syncPlatformMsg && resyncNeedsLogin && (
          sidecarNeedsSetup ? (
            <a href="/settings" className="ml-2 text-xs text-blue-400 hover:text-blue-300 underline">Set up sidecar in Settings to fix this →</a>
          ) : sidecarInfo ? (
            <a
              href={sidecarInfo.novncUrl || `/vnc/vnc.html?autoconnect=true&resize=scale`}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-2 text-xs text-blue-400 hover:text-blue-300 underline"
            >
              Login page is already open — connect to sidecar →
            </a>
          ) : null
        )}
        {/* Mount point for the browser extension's live sync-status banner.
            Kept, but it is no longer where the status comes from: the
            extension is not what runs these syncs any more, so this element
            stays empty in practice. components/SyncStatusIndicator.tsx reads
            the ExtensionCommand queue directly and draws the corner banner
            for whichever worker actually claims the command. Removing this
            would silently break the banner for anyone still running the
            extension for the commands the sidecar does not cover. */}
        <div data-rt-sync-target className="mt-1"></div>
      </div>

      <div className="flex gap-3 flex-wrap items-center">
        <div className="relative w-64">
          <input
            type="text"
            placeholder="Search item, buyer, order #, tracking, card…"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="bg-gray-900 border border-gray-700 rounded-md pl-3 pr-8 py-1.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-blue-500 w-full"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-300 text-base leading-none"
              title="Clear search"
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>

        {/* Status filter — multi-select. "All" clears the set. */}
        <div className="flex flex-wrap gap-1">
          <button onClick={() => toggleStatus('all')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors ${isAllSelected ? 'bg-blue-600 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            All
          </button>
          <button onClick={() => toggleStatus('needs_info')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('needs_info') ? 'bg-yellow-600 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Needs Info
            {needsInfoCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('needs_info') ? 'bg-yellow-500 text-white' : 'bg-yellow-900/60 text-yellow-400'}`}>
                {needsInfoCount}
              </span>
            )}
          </button>
          <button onClick={() => toggleStatus('overdue')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('overdue') ? 'bg-red-700 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Overdue
            {overdueCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('overdue') ? 'bg-red-500 text-white' : 'bg-red-900/60 text-red-400'}`}>
                {overdueCount}
              </span>
            )}
          </button>
          <button onClick={() => toggleStatus('paid')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('paid') ? 'bg-green-700 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Paid
            {paidCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('paid') ? 'bg-green-500 text-white' : 'bg-green-900/60 text-green-400'}`}>
                {paidCount}
              </span>
            )}
          </button>
          <button onClick={() => toggleStatus('partial')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('partial') ? 'bg-blue-700 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Partial
            {partialCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('partial') ? 'bg-blue-500 text-white' : 'bg-blue-900/60 text-blue-400'}`}>
                {partialCount}
              </span>
            )}
          </button>
          <button onClick={() => toggleStatus('pending')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('pending') ? 'bg-yellow-700 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Pending
            {pendingCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('pending') ? 'bg-yellow-500 text-white' : 'bg-yellow-900/60 text-yellow-400'}`}>
                {pendingCount}
              </span>
            )}
          </button>
          <button onClick={() => toggleStatus('returns')}
            className={`px-3 py-1.5 rounded-md text-sm transition-colors flex items-center gap-1.5 ${statusActive('returns') ? 'bg-orange-700 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
            Returns
            {returnsCount > 0 && (
              <span className={`text-xs rounded-full px-1.5 py-0.5 font-medium ${statusActive('returns') ? 'bg-orange-500 text-white' : 'bg-orange-900/60 text-orange-400'}`}>
                {returnsCount}
              </span>
            )}
          </button>
        </div>

        {/* Platform filter */}
        <div className="flex flex-wrap gap-1">
          {PLATFORMS.map(p => (
            <button key={p} onClick={() => setPlatform(p)}
              className={`px-3 py-1.5 rounded-md text-sm transition-colors ${platform === p ? 'bg-gray-600 text-white' : 'bg-gray-900 border border-gray-700 text-gray-400 hover:text-white'}`}>
              {p}
            </button>
          ))}
        </div>

        {/* Group filter */}
        {groups.length > 1 && (
          <select
            value={groupFilter}
            onChange={e => setGroupFilter(e.target.value)}
            className="bg-gray-900 border border-gray-700 rounded-md px-3 py-1.5 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
          >
            {groups.map(g => (
              <option key={g} value={g}>{g === 'All' ? 'All Groups' : g}</option>
            ))}
          </select>
        )}

        <label className="ml-auto flex items-center gap-1.5 text-sm text-gray-400" title="A search still finds cancelled orders">
          <input type="checkbox" checked={hideCancelled} onChange={e => setHideCancelled(e.target.checked)} className="accent-blue-500" />
          Hide cancelled
        </label>

        {/* Date window */}
        <select
          value={dateWindow}
          onChange={e => setDateWindow(e.target.value as DateWindow)}
          className="bg-gray-900 border border-gray-700 rounded-md px-2 py-1.5 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
        >
          {DATE_WINDOWS.map(w => <option key={w.value} value={w.value}>{w.label}</option>)}
        </select>
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-900 bg-red-950/40 px-4 py-3 text-sm text-red-300">
          <span className="min-w-0 break-words">Could not load your orders{orders.length > 0 ? ', so this list may be out of date' : ''}. ({loadError})</span>
          <button onClick={() => { setLoading(true); loadOrders(); }} disabled={loading}
            className="bg-red-900/60 hover:bg-red-900 disabled:opacity-50 text-red-200 px-3 py-1.5 rounded-md transition-colors whitespace-nowrap">
            {loading ? 'Loading…' : 'Try again'}
          </button>
        </div>
      )}

      {loading && filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-700 py-12 text-center text-gray-500">Loading orders…</div>
      ) : loadError && orders.length === 0 ? null : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-700 py-12 text-center text-gray-500">
          {statuses.includes('needs_info') ? 'All orders are complete.' : 'No orders found.'}
        </div>
      ) : (
        <>
        {/* Mobile: card list (< md). Same data, same badges, tap to open. */}
        <div className="md:hidden space-y-3">
          {shown.map(o => {
            const incomplete = needsInfo(o);
            const p = profit(o);
            const isSelected = selected.has(o.id);
            return (
              <div
                key={o.id}
                onClick={e => {
                  const el = e.target as HTMLElement;
                  if (el.closest('a,button,input,label')) return;
                  router.push(`/orders/${o.id}?from=${fromParam}`);
                }}
                className={`rounded-lg border border-gray-800 p-3 space-y-2 cursor-pointer ${incomplete ? 'opacity-75' : ''} ${changedIds.has(o.id) ? 'bg-yellow-950/40' : isSelected ? 'bg-blue-950/30' : 'bg-gray-950'} ${rowBorder(o)}`}
              >
                <div className="flex items-start gap-2">
                  <input type="checkbox" checked={isSelected} onChange={() => toggleOne(o.id)} disabled={preview} className="accent-blue-500 mt-1 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <Link href={`/orders/${o.id}?from=${fromParam}`} className="hover:text-blue-400 transition-colors block truncate font-medium">
                      {o.itemDescription || '—'}
                    </Link>
                    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 mt-0.5">
                      <span className="text-xs text-gray-500">
                        {formatOrderDate(o.orderDate, { dateOnly: true })} · {o.platform}
                        {o.buyer?.name ? <> · {o.buyer.name}</> : <span className="text-yellow-600" title="No group yet: the ship-to address and the item did not place it"> · needs group</span>}
                        {o.orderNumber && <span className="font-mono"> · #{o.orderNumber}</span>}
                      </span>
                      {/* Badge wrapper: below sm the badge flows inline after the meta text (or wraps to its own line, left-aligned) — a bare `ml-auto` pushed it to the right edge of that wrapped line and made its vertical placement inconsistent card-to-card. At sm+ (640–768px, where this card list is still shown) the original end-aligned look is kept exactly. */}
                      <div className="flex gap-1 sm:ml-auto sm:flex-wrap sm:justify-end">
                        <StatusBadges o={o} />
                      </div>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    {hasPnl(o)
                      ? <span className={`font-medium ${p >= 0 ? 'text-green-400' : 'text-red-400'}`}>{fmt(p)}</span>
                      : <span className="text-gray-600">—</span>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1 items-start">
                  <GroupWarningChips o={o} />
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-gray-500 text-xs">
                    Cost: {o.cost === 0 ? <span className="text-yellow-600">needed</span> : <CostCell o={o} />}
                    {' · '}Sale: {o.salePrice != null
                      ? <span className="text-gray-300">{fmt(o.salePrice)}{payoutMismatch(o) ? ' ⚠' : ''}</span>
                      : <span className="text-yellow-600">needed</span>}
                  </span>
                  <Link href={`/orders/${o.id}?from=${fromParam}`}
                    className={`text-xs transition-colors ${incomplete ? 'text-yellow-600 hover:text-yellow-400' : 'text-gray-500 hover:text-white'}`}>
                    {incomplete ? 'Fill in →' : 'Edit'}
                  </Link>
                </div>
              </div>
            );
          })}
        </div>

        {/* Desktop: full table (md+) */}
        <div className="hidden md:block rounded-lg border border-gray-800 overflow-x-auto">
          <table className="w-full text-sm table-fixed">
            <thead className="bg-gray-900 text-gray-400 text-xs uppercase">
              <tr>
                <th className="px-3 py-2 w-8">
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} disabled={preview} className="accent-blue-500" />
                </th>
                {/* Every column in this table is deliberately text-center, including Item (both
                    its title and order-number line) and the money columns -- settled 2026-08-23
                    after repeated confusion from a mixed left/center/right scheme. Keep new
                    columns consistent with this. */}
                {/* w-20 (80px) was narrower than the date it holds: MM/DD/YYYY at
                    text-sm is ~76px, and with px-4 the cell only had 48px of content
                    box, so a whitespace-nowrap centred date spilled out both sides and
                    ended up touching the order number in the Item cell. Sized to fit
                    the text, with the padding trimmed on the data cells so the width
                    Item gives up stays small. */}
                <SortHeader label="Date" col="date" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} align="center" className="w-[104px]" />
                <th className="px-4 py-2 text-center text-gray-400">Item</th>
                <th className="hidden sm:table-cell px-4 py-2 text-center text-gray-400 w-20">Platform</th>
                <SortHeader label="Group" col="buyer" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} align="center" className="w-32" />
                <th className="px-4 py-2 text-center text-gray-400 w-[110px]">Status</th>
                <SortHeader label="Cost" col="cost" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} align="center" className="w-20" />
                <th className="hidden lg:table-cell px-4 py-2 text-center text-gray-400 w-20">Cashback</th>
                <th className="hidden lg:table-cell px-4 py-2 text-center text-gray-400 w-20 whitespace-nowrap">Portal CB</th>
                <th className="hidden lg:table-cell px-4 py-2 text-center text-gray-400 w-24">Miles</th>
                <SortHeader label="Sale" col="sale" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} align="center" className="w-20" />
                <SortHeader label="P&L" col="profit" sortBy={sortBy} sortDir={sortDir} onSort={handleSort} align="center" className="w-24" />
                <th className="px-3 py-2 w-12"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800">
              {shown.map(o => {
                const incomplete = needsInfo(o);
                const p = profit(o);
                const cb = keptCashback(o); // net of returns, as the P&L beside it
                const isSelected = selected.has(o.id);
                return (
                  <tr
                    key={o.id}
                    onClick={e => {
                      const el = e.target as HTMLElement;
                      if (el.closest('a,button,input,label')) return;
                      router.push(`/orders/${o.id}?from=${fromParam}`);
                    }}
                    className={`hover:bg-gray-900/50 cursor-pointer ${incomplete ? 'opacity-75' : ''} ${changedIds.has(o.id) ? 'bg-yellow-950/40' : isSelected ? 'bg-blue-950/30' : ''} ${rowBorder(o)}`}>
                    <td className="px-3 py-2">
                      <input type="checkbox" checked={isSelected} onChange={() => toggleOne(o.id)} disabled={preview} className="accent-blue-500" />
                    </td>
                    <td className="px-2 py-2 text-gray-400 whitespace-nowrap text-center">{formatOrderDate(o.orderDate, { dateOnly: true })}</td>
                    <td className="px-4 py-2 overflow-hidden text-center">
                      {/* Up to two lines of the item name (line-clamp-2), but no min-h
                          reserve -- same reasoning as the order-number span below: a
                          short one-line title would otherwise carry a permanent blank
                          gap before the order number starts, with nothing to balance it
                          above. Sized to its own content; an occasional two-line title
                          makes that row marginally taller than its neighbors. */}
                      <Link href={`/orders/${o.id}?from=${fromParam}`} className="hover:text-blue-400 transition-colors line-clamp-2">
                        {o.itemDescription || '—'}
                      </Link>
                      {o.orderNumber && (() => {
                        const href = merchantUrl(o.platform, o.orderNumber, o.sourceUrl);
                        // Hyphenated order numbers (Amazon 123-4567890-1234567) get a
                        // <wbr/> after each hyphen so the wrap lands on the hyphen rather
                        // than mid-digit. Walmart's are NOT hyphenated in practice --
                        // they arrive as one unbroken 16-digit run (2000148663318260),
                        // which has no wrap opportunity at all, so this cell used to clip
                        // them instead of wrapping. break-words lets a run with no break
                        // opportunity of its own split rather than overflow; the <wbr/>
                        // points are still preferred, so hyphenated numbers keep breaking
                        // where they read best. No reserved min-h here: any fixed value
                        // reserves blank space below the actual text for every row that
                        // doesn't need it (which is nearly all of them), producing a
                        // visibly lopsided cell -- room below the order number, none
                        // above the item title. Letting each row size to its own content
                        // means an occasional 2-line number makes that one row slightly
                        // taller than its neighbors, which reads far better than a
                        // permanent gap in every row.
                        const segments = o.orderNumber.split('-');
                        const label = segments.length > 1
                          ? segments.map((seg, i) => (
                              <span key={i}>{i > 0 && <>-<wbr /></>}{seg}</span>
                            ))
                          : o.orderNumber;
                        const className = 'text-xs font-mono block text-center mt-1 break-words' + (href ? ' text-blue-400 hover:underline' : ' text-gray-500');
                        return href
                          ? <a href={href} target="_blank" rel="noreferrer" className={className}>#{label}</a>
                          : <span className={className}>#{label}</span>;
                      })()}
                    </td>
                    <td className="hidden sm:table-cell px-4 py-2 text-gray-400 text-center">{o.platform}</td>
                    <td className="px-4 py-2 overflow-hidden text-center">
                      {o.buyer?.name
                        ? <div className="flex flex-col gap-0.5 items-center">
                            <span className="text-gray-400 truncate block">{o.buyer.name}</span>
                            <GroupWarningChips o={o} />
                          </div>
                        : <span className="text-yellow-600 text-xs" title="No group yet: the ship-to address and the item did not place it">needs group</span>}
                    </td>
                    <td className="px-2 py-2 text-center">
                      <StatusBadges o={o} />
                    </td>
                    <td className="px-4 py-2 text-center">
                      {o.cancelled
                        ? <span className="text-gray-600 text-xs">Cancelled</span>
                        : o.cost === 0
                          ? <span className="text-yellow-600 text-xs">needed</span>
                          : <CostCell o={o} />}
                    </td>
                    {/* A flex column centers the Exec line even when it is wider than this fixed-width column: it spills evenly into both paddings instead of off to the right. */}
                    <td className="hidden lg:table-cell px-4 py-2 text-center text-green-400/70">{o.cancelled ? <span className="text-gray-600">—</span> : <div className="flex flex-col items-center">
                      <span>{cb.card > 0 ? fmt(cb.card) : '—'}</span>
                      {(o.retailerReward ?? 0) > 0 && <div className="text-[11px] text-green-400/50 whitespace-nowrap" title="Retailer promo credit: info only, counted when spent on a later order">+{fmt(o.retailerReward!)} reward</div>}
                    </div>}</td>
                    <td className="hidden lg:table-cell px-4 py-2 text-center text-green-400/70">{o.cancelled ? <span className="text-gray-600">—</span> : cb.portal > 0 ? fmt(cb.portal) : '—'}</td>
                    <td className="hidden lg:table-cell px-4 py-2 text-center text-blue-400/70"><div className="flex flex-col items-center">
                      <span>{(() => { const m = estimatedMiles(o); if (!m) return '—'; const prog = o.card?.milesProgram; return prog ? `${m.toLocaleString()} ${prog}` : m.toLocaleString(); })()}</span>
                      {!o.cancelled && (o.memberReward ?? 0) > 0 && <div className="text-[11px] text-blue-400/50 whitespace-nowrap" title="Costco Executive reward: counted like points, not in profit">{fmt(o.memberReward!)} Costco Cash</div>}
                    </div></td>
                    <td className="px-4 py-2 text-center whitespace-nowrap">
                      {o.cancelled
                        ? <span className="text-gray-600 text-xs">Cancelled</span>
                        : o.salePrice != null
                          ? <div className="flex flex-col items-center gap-1">
                              <span>{fmt(o.salePrice)}</span>
                              {payoutMismatch(o) && (() => {
                                const ref = (o.bgExpectedPayout != null && o.bgExpectedPayout > 0) ? o.bgExpectedPayout : o.bgPaidAmount!;
                                return (
                                  <span className="inline-flex items-center whitespace-nowrap px-1.5 py-0.5 rounded text-xs font-medium bg-orange-900/50 text-orange-300" title={`Paid/expected ${fmt(ref)}`}>
                                    ≠ {fmt(ref)}
                                  </span>
                                );
                              })()}
                            </div>
                          : <span className="text-yellow-600 text-xs">needed</span>}
                    </td>
                    <td className="px-4 py-2 text-center font-medium whitespace-nowrap">
                      {o.cancelled
                        ? <span className="text-gray-600 text-xs">Cancelled</span>
                        : hasPnl(o)
                          ? <span className={p >= 0 ? 'text-green-400' : 'text-red-400'}>{fmt(p)}</span>
                          : <span className="text-gray-600">—</span>}
                    </td>
                    <td className="px-3 py-2 text-center">
                      <Link href={`/orders/${o.id}?from=${fromParam}`}
                        className={`text-xs transition-colors ${incomplete ? 'text-yellow-600 hover:text-yellow-400' : 'text-gray-500 hover:text-white'}`}>
                        {incomplete ? 'Fill in →' : 'Edit'}
                      </Link>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {shown.length < sorted.length && (
          <div ref={listEnd} className="py-2 text-center text-xs text-gray-500">Showing {shown.length} of {sorted.length}. Scroll for more.</div>
        )}
        </>
      )}
    </div>
  );
}

export default function OrdersPage() {
  return <Suspense><OrdersPageInner /></Suspense>;
}
