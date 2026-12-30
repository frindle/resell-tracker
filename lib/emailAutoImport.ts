import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { sendPushover, type PushoverOptions } from '@/lib/pushover';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { cloudflareCreds, INBOX_MODE_KEY } from '@/lib/emailCreds';
import { onEmailPing } from '@/lib/emailPing';
import { extractLabelPdf } from '@/lib/walmartLabelPdf';
import { fetchCloudflareOrderEmails, fetchCloudflareRaw, deleteCloudflareMessages, forgetListings, type ParsedCache, type CloudflareCreds } from '@/lib/emailCloudflare';
import { mergeEmailImportRows, routeEmail } from '@/lib/emailParse';
import { planAutoImport, combinedBoxProblem, type CombinedBox, cancelledOnlyNumbers, splitActed, ACTED_HOLD_REASONS, sendActionNeededAlerts, parseMissLine, needsAttention, digitsOf, trackingNudgeText, cancelAction, cancelFillsItem, cancelWritesTotal, delayAction, cancelNoteText, refundLine, refundNoteText, planReturnRefund, refundKey, type RefundEmail, type RefundAction, type HeldEmail, type ShippedNoTracking, type UserBatch, type ActionNeededEmail, type CancelEmail, type CancelNote, type DelayEmail, type AddressUpdateEmail, addressUpdateBuyer, type BgExpiryEmail, type BgPriceChangeEmail, type OrderEvidence } from '@/lib/emailAutoImportPlan';
import type { ParsedEmailOrder } from '@/lib/emailMessage';
import { carrierKey } from '@/lib/carrierQueue';
import { applyPayments, type PayPalDb } from '@/lib/paypalApplyDb';
import { cancelLiveOrder, releaseCancelledOrder, UNCANCELLED_FIELD } from '@/lib/orderCancel';
import { cancelDate, logCancel, type CancelLog } from '@/lib/orderCancelLog';
import { planBfmrCancel, type BfmrCancelPlan } from '@/lib/bfmrCancelPlan';
import { bfmrLinesFor, cancelOnBfmr } from '@/lib/bfmrCancelRun';
import { MERCHANTS_KEY, parseLearnedMerchants } from '@/lib/merchants';
import { queueEmailVisits } from '@/lib/amazonVisitQueue';
import { trackingUserId } from '@/lib/amazonTracking';
import { planGapFill, gapFillLine, isUselessDescription, type GapOrder } from '@/lib/gapFill';
import { withDelayNote, withCancelledTotal, hasCancelledTotal, addLine } from '@/lib/orderNotes';
import { CANCEL_REDUCE_KEY, cancelReduceOn, cancelledItem, planPartialCancel, planBfmrPartial, partialNoteLine, partialItemNoted, undeliverableNoteLine, undeliverableNoted, undeliverableIsWholeOrder, type PartialLine } from '@/lib/cancelReducePlan';
import { bgReduceLines } from '@/lib/cancelReduceRun';
import { cutPartialLink } from '@/lib/partialCancelLink';
import { planCommitmentExpiry, EXPIRED, type CommitmentRow } from '@/lib/commitmentExpiry';
import { backfillTargets, fillsFromArchive, backfillLine, runBackfillOnce, digits as backfillDigits } from '@/lib/cancelledBackfill';
import { REFUND_CHECK_PURPOSE, refundCheckOrdersOf, planRefundChecks } from '@/lib/walmartRefundCheck';
import { kickSidecarPoll } from '@/lib/sidecarKick';
import { commandTarget } from '@/lib/commandWorker';
import { alertCouldNotGet } from '@/lib/fillFailureRun';
import { isBgConfigured } from '@/lib/bgAuth';
import { runBgReceiptSync } from '@/lib/bgSync';
import { syncBgCommitments } from '@/lib/bgCommitmentSync';
import { runBgAutoPayout } from '@/lib/bgPayoutRun';
import { runBgAutoRelease } from '@/lib/bgAutoReleaseRun';
import { unmatchedReceipts, shouldRunReceiptSync, freshAlerts, alertKey, receiptAlertText, planReceiptFailure, receiptSyncOutcome, dueUserFailAlerts, userSyncFailText, NO_RECEIPT_FAILURES, type ReceiptSyncSummary, type ReceiptFailState, type BgReceiptEmail } from '@/lib/bgReceiptEmail';
import { gated } from './primaryFlag.ts';
import { sameTerms, termsAfter } from '@/lib/bgPriceChange';
import { repriceCommitmentOrders, previewCommitmentReprice, notifyPriceChange, worthTelling } from '@/lib/commitmentReprice';
import { loopbackPost } from '@/lib/autoSync';
import { applyWalmartReturnLabels } from '@/lib/walmartReturnLabelDb';
import { queueAmazonReturnLabelFetches } from '@/lib/amazonReturnLabelDb';
import { applyAmazonReturnEvents, deleteUndeliverableReturns, defaultDeps as returnDeps } from '@/lib/amazonReturnEventDb';
import { ingestEgiftEmails, sweepEgiftScrapes } from '@/lib/egiftIngestDb';
import { ingestUberGiftEmails } from '@/lib/uberGiftIngestDb';
import { ingestAmazonGiftEmails } from '@/lib/amazonGiftIngestDb';
import { ingestCashstarGiftEmails } from '@/lib/cashstarGiftIngestDb';
import { applyAmazonRewardEmails } from '@/lib/amazonRewardDb';
import { recordRemittanceEmails } from '@/lib/remittanceRun';
import { syncAfterBfmrPayment } from '@/lib/bfmrPaymentSync';
import { backfillEgiftFromArchive, egiftBackfillLine, EGIFT_BACKFILL_KEY } from '@/lib/egiftBackfill';
import { recordExpectedDeliveries, recordShippedEmails, type ExpectedObservation } from '@/lib/expectedDeliveryDb';
import { refreshDeadline } from '@/lib/deliveryDeadlineDb';
import { runInboxTriage } from '@/lib/inboxTriageRun';
import { crossCheckOn, enqueueCrossChecks, runEmailCrossCheck } from '@/lib/emailCrossCheckRun';
import { ACTED_KINDS, snapshotOf } from '@/lib/emailCrossCheck';
import { answerCardIssues } from '@/lib/cardcenterIssue';
import { UnparsedTally, reportUnparsed, UNCONFIRMED_CANCEL_SIGNAL } from '@/lib/escalation';

// Automatic order-email import. Every 5 minutes it reads the Cloudflare order
// inbox, imports what the Email tab would import by default (see
// emailAutoImportPlan.ts), and removes those emails from the inbox. Emails it
// leaves behind wait on the Email tab; each one gets one PII-free log line and
// one Pushover note to its user (or to everyone when no user claims it).
//
// Turned off with the global setting email_auto_import = "off".

const POLL_MS = 5 * 60 * 1000;
const BOOT_DELAY_MS = 2 * 60 * 1000;
export const AUTO_IMPORT_KEY = 'email_auto_import';
const ALERTED_KEY = 'email_auto_import_alerted';
const ALERTED_MAX = 500;
// Ids of cancel emails this code acted on and left held for a person: read again, they do nothing and log nothing.
const ACTED_KEY = 'email_auto_cancel_acted';
// Prefix in that list for a cancel email whose amount was below the order's cost: it is read again, but never as a whole-order cancel.
const SHORT = 'short:';
const shortOrder = (id: number) => `${SHORT}order:${id}`;

const cache: ParsedCache = new Map();
// Buying-group mail no parser recognized, counted per kind for the life of the process (lib/escalation.ts).
const unparsed = new UnparsedTally();
// Cancel mail the import did not apply (not the store's own stated cancel), per store and subject shape (lib/escalation.ts, shapes only).
const unconfirmedCancel = new UnparsedTally(50, UNCONFIRMED_CANCEL_SIGNAL);
const laDay = (d: Date): string => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
let running = false;
let lastReceiptSyncAt: number | null = null;
let receiptFail: ReceiptFailState = NO_RECEIPT_FAILURES;
const userFailAlertAt = new Map<number, number>();

function baseUrl(): string {
  return `http://127.0.0.1:${process.env.PORT ?? 3000}`;
}

// The import route is the one place orders are created and updated (buyer
// match, cards, tracking submit, BFMR auto-link, books). Call it over loopback
// as the user, the way lib/autoSync.ts calls the sync routes.
async function importAs(uid: number, rows: unknown[]): Promise<Record<string, number>> {
  const secret = process.env.EXTENSION_SHARED_SECRET;
  const res = await fetch(`${baseUrl()}/api/import`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Extension-User-Id': String(uid),
      ...(secret ? { 'X-Extension-Secret': secret } : {}),
    },
    body: JSON.stringify(rows),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`/api/import → ${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
  return res.json();
}

async function alertedIds(): Promise<string[]> {
  try {
    const v = JSON.parse((await getSetting(null, ALERTED_KEY))?.value ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function actedIds(): Promise<Set<string>> {
  try {
    const v = JSON.parse((await getSetting(null, ACTED_KEY))?.value ?? '[]');
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

async function notify(userIds: number[], message: string, opts?: PushoverOptions): Promise<void> {
  for (const uid of userIds) {
    const [key, token] = await Promise.all([getSetting(uid, 'pushover_user_key'), getSetting(uid, 'pushover_app_token')]);
    if (!key?.value || !token?.value) continue;
    await sendPushover(key.value, token.value, message, opts?.priority != null && opts.priority >= 1 ? 'Order email: answer needed' : 'Order email', opts).catch(e => console.error('[email-auto-import] pushover failed:', String(e).slice(0, 160)));
  }
}

/**
 * A store asked the owner a question. One high-priority push per email (sounds through quiet hours, never repeats; deduped by email id with the held alerts),
 * with the tracker's order id and item when the order is found. The order itself is never touched.
 */
async function alertActionNeeded(list: ActionNeededEmail[]): Promise<void> {
  await sendActionNeededAlerts(list, {
    alerted: alertedIds,
    // Inbox mail expires after 30 days, so the newest ids are all that matter.
    save: async ids => { await upsertSetting(null, ALERTED_KEY, JSON.stringify(ids.slice(-ALERTED_MAX))); },
    findOrder: async (userId, num) => {
      const rows = await prisma.order.findMany({ where: { userId, orderNumber: { not: null } }, select: { id: true, orderNumber: true, itemDescription: true } });
      const hit = rows.find(o => digitsOf(o.orderNumber) === num);
      return hit ? { id: hit.id, item: hit.itemDescription } : undefined;
    },
    push: (userId, _a, text) => pushAsk(userId, text),
    log: line => console.log(line),
  });
}

/**
 * One high-priority push for a store's question. Unlike notify, a failure is not swallowed: false when the user has no
 * Pushover keys, and a Pushover error throws, so sendActionNeededAlerts records the ask only once a push really went out.
 */
async function pushAsk(userId: number, message: string): Promise<boolean> {
  const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
  if (!key?.value || !token?.value) return false;
  await sendPushover(key.value, token.value, message, 'Order email: answer needed', { priority: 1 });
  return true;
}

const loggedAsks = new Set<string>();
/**
 * Held emails (a cancel not applied, partial cancels, negations, forwards, new stores, ...) are settled by later mail (resolveHeldCancel) or inbox triage,
 * never by the owner: they get a log line and the order's "cancel not applied" badge, and no push. Only alertActionNeeded (a store's question or a deadline) pushes.
 */
async function alertHeld(held: HeldEmail[]): Promise<void> {
  const worth = held.filter(h => needsAttention(h.reason) && h.reason !== 'action-needed');
  if (!worth.length) return;
  const seen = await alertedIds();
  const fresh = worth.filter(h => !seen.includes(h.id) && !loggedAsks.has(h.id));
  if (!fresh.length) return;
  for (const h of fresh) console.log(parseMissLine(h));
  // A store's question held for now (its order not imported yet) is not recorded: the alerted ids also dedupe the asks'
  // pushes (sendActionNeededAlerts), and it must still be pushed once its order is known. It is logged once per process.
  for (const h of fresh) if (h.kind === 'action-needed') loggedAsks.add(h.id);
  while (loggedAsks.size > ALERTED_MAX) loggedAsks.delete(loggedAsks.values().next().value as string);
  const record = fresh.filter(h => h.kind !== 'action-needed').map(h => h.id);
  // Inbox mail expires after 30 days, so the newest ids are all that matter.
  if (record.length) await upsertSetting(null, ALERTED_KEY, JSON.stringify([...seen, ...record].slice(-ALERTED_MAX)));
}

// One box, several orders: the email's item count must be what the orders' group links add up to. Each order's own
// count is checked against its Amazon page when its package is matched (lib/bfmrPackageMatch.ts).
async function checkCombinedBox(box: CombinedBox): Promise<void> {
  const rows = await prisma.order.findMany({
    where: { userId: box.userId, platform: 'Amazon', cancelled: false },
    select: { id: true, orderNumber: true, bfmrLinks: { select: { quantity: true } }, commitmentLinks: { select: { quantity: true } } },
  });
  const orders = rows.filter(o => box.orders.includes(digitsOf(o.orderNumber))).map(o => ({ id: o.id, units: [...o.bfmrLinks, ...o.commitmentLinks].reduce((n, l) => n + l.quantity, 0) }));
  const known = orders.length === box.orders.length && orders.every(o => o.units > 0);
  const problem = known ? combinedBoxProblem(box.units, orders) : null;
  console.log(`[combined-box] orders=${orders.map(o => `${o.id}:${o.units}`).join(',')} email=${box.units} ${!known ? 'not-checked' : problem ? 'MISMATCH' : 'ok'}`);
  if (problem) await notify([box.userId], problem);
}

// Orders that shipped with no tracking number in the email and still have none
// after the import (another email or a sync may have filled it in). Amazon
// orders on the sidecar's account are looked up automatically (sidecar first,
// then the Brave extension: lib/amazonTracking.ts); everything else gets one note.
async function nudgeMissingTracking(list: ShippedNoTracking[], importedUsers: ReadonlySet<number>): Promise<void> {
  const byUser = new Map<number, ShippedNoTracking[]>();
  for (const x of list) if (importedUsers.has(x.userId)) byUser.set(x.userId, [...(byUser.get(x.userId) ?? []), x]);
  for (const [uid, items] of byUser) {
    const bare = await prisma.order.findMany({
      where: { userId: uid, cancelled: false, OR: [{ trackingNumbers: null }, { trackingNumbers: '' }] },
      select: { orderNumber: true },
    });
    const fullNumber = new Map(bare.map(o => [digitsOf(o.orderNumber), String(o.orderNumber ?? '')]));
    const seen = new Set<string>();
    let still = items.filter(x => fullNumber.has(x.order) && !seen.has(x.order) && seen.add(x.order));
    // Walmart orders on the sidecar's account get their tracking from the
    // Walmart sync that fillGaps queued, so no note for those.
    if (uid === trackingUserId()) still = still.filter(x => x.platform !== 'Walmart');
    if (!still.length) continue;
    for (const x of still) console.log(`[email-parse-miss] platform=${x.platform} kind=shipped reason=shipped-without-tracking user=${uid}`);

    const amazon = still.filter(x => x.platform === 'Amazon');
    if (amazon.length) {
      // The visit queue (queueEmailVisits, run just before) takes these for the
      // browser's account; for any other user's Amazon orders the note stays.
      if (uid === trackingUserId()) still = still.filter(x => x.platform !== 'Amazon');
    }
    if (still.length) await notify([uid], trackingNudgeText(still));
  }
}

// Orders just imported for the sidecar's account that are still missing an
// item, address, tracking number or (Costco) card queue the store's page
// lookup now rather than waiting for the next scheduled sync (lib/gapFill.ts). The sidecar (Walmart) and the
// browser (Costco) are each signed in to one account, so other users' orders are left to the email and the
// AI backup parser.
// One waiting SYNC_COSTCO_ORDER takes the new orders too, rather than a
// second row per email. It runs in the browser extension, which is signed in
// to the Costco account of the tracker user it is set up as, so only that
// user's orders are queued; other users' orders wait for the email.
async function queueCostcoDetails(uid: number, orderNumbers: string[]): Promise<void> {
  if (uid !== trackingUserId()) {
    console.log(`[gap-fill] Costco details not queued: user is not the browser's account orders=${orderNumbers.length}`);
    return;
  }
  await queueOrderDetails('SYNC_COSTCO_ORDER', uid, orderNumbers);
}

// One waiting per-order command of this type for this user takes more
// orders too. The payload names the user so a later failure note goes only to
// the order's owner. The worker (sidecar or extension) comes from
// lib/commandWorker.ts.
async function queueOrderDetails(type: 'SYNC_COSTCO_ORDER' | 'SYNC_WALMART_ORDER', uid: number, orderNumbers: string[]): Promise<void> {
  const targetBrowser = commandTarget(type);
  const pending = await prisma.extensionCommand.findMany({ where: { type, targetBrowser, status: 'pending' }, select: { id: true, payload: true } });
  const parse = (payload: string | null): { orderNumbers?: unknown; userId?: unknown; purpose?: unknown } => { try { return JSON.parse(payload ?? '{}'); } catch { return {}; } };
  // A delivery re-read (lib/walmartDeliveryRecheck.ts) is not a gap fill: its orders are not checked for blanks after.
  const waiting = pending.find(c => parse(c.payload).userId === uid && parse(c.payload).purpose == null);
  if (!waiting) {
    await prisma.extensionCommand.create({ data: { type, targetBrowser, payload: JSON.stringify({ orderNumbers, userId: uid }) } });
    return;
  }
  const had = (Array.isArray(parse(waiting.payload).orderNumbers) ? parse(waiting.payload).orderNumbers as unknown[] : []).map(String);
  const merged = [...new Set([...had, ...orderNumbers])];
  if (merged.length !== had.length) await prisma.extensionCommand.update({ where: { id: waiting.id }, data: { payload: JSON.stringify({ orderNumbers: merged, userId: uid }) } });
}

/** One page read per held no-reason Walmart refund's order, at most once per order per day (lib/walmartRefundCheck.ts). */
async function queueRefundChecks(checks: readonly { userId: number; order: string }[]): Promise<void> {
  const now = new Date();
  const past = await prisma.extensionCommand.findMany({
    where: { type: 'SYNC_WALMART_ORDER', createdAt: { gte: new Date(now.getTime() - 24 * 60 * 60 * 1000) } },
    select: { createdAt: true, payload: true },
  });
  const history = past.map(c => ({ createdAt: c.createdAt, orderNumbers: refundCheckOrdersOf(c.payload) })).filter(h => h.orderNumbers.length);
  const byUser = new Map<number, string[]>();
  for (const c of checks) byUser.set(c.userId, [...(byUser.get(c.userId) ?? []), c.order]);
  let queued = 0;
  for (const [userId, wanted] of byUser) {
    const orderNumbers = planRefundChecks(wanted, history, now);
    if (!orderNumbers.length) continue;
    const targetBrowser = commandTarget('SYNC_WALMART_ORDER');
    await prisma.extensionCommand.create({ data: { type: 'SYNC_WALMART_ORDER', targetBrowser, payload: JSON.stringify({ orderNumbers, userId, purpose: REFUND_CHECK_PURPOSE }) } });
    queued += orderNumbers.length;
  }
  if (queued) { console.log(`[email-refund-check] queued ${queued} order page read(s)`); kickSidecarPoll(); }
}

// `cancelled` names cancelled orders (digits only) to fill like live ones: item,
// card and address from the order page, never tracking. Other cancelled orders
// are left alone.
async function fillGaps(batch: UserBatch | undefined, uid: number, cancelled: ReadonlySet<string> = new Set()): Promise<void> {
  if (!batch?.inputs.length && !cancelled.size) return;
  const wanted = new Set([...(batch?.inputs ?? []).map(i => digitsOf(i.orderNumber)).filter(Boolean), ...cancelled]);
  const shipped = new Set((batch?.inputs ?? []).filter(i => i.kind !== 'ordered').map(i => digitsOf(i.orderNumber)));
  const rows = await prisma.order.findMany({
    where: { userId: uid, orderNumber: { not: null }, platform: { in: ['Walmart', 'Costco', 'Amazon'] }, ...(cancelled.size ? {} : { cancelled: false }) },
    select: { platform: true, orderNumber: true, itemDescription: true, shippingAddress: true, trackingNumbers: true, cardId: true, cancelled: true, buyerId: true },
    orderBy: { id: 'desc' },
    take: 500,
  });
  const orders: GapOrder[] = rows
    .filter(o => wanted.has(digitsOf(o.orderNumber)) && (!o.cancelled || cancelled.has(digitsOf(o.orderNumber))))
    .map(o => ({ ...o, platform: String(o.platform ?? ''), orderNumber: String(o.orderNumber ?? ''), shipped: shipped.has(digitsOf(o.orderNumber)) && !o.cancelled }));
  await queueGapFill(uid, orders);
}

/**
 * Queues the store's per-order page read for each order that still lacks
 * something its page can give (item, address, tracking, card, group). Returns
 * the queued counts per store.
 */
export async function queueGapFill(uid: number, orders: readonly GapOrder[]): Promise<{ walmart: number; costco: number; amazon: number }> {
  // Amazon orders go through the visit queue (queueEmailVisits), not from here.
  const plan = { ...planGapFill(orders), amazonOrders: [] as string[] };
  const counts = { walmart: plan.walmartOrders.length, costco: plan.costcoOrders.length, amazon: plan.amazonOrders.length };
  if (!counts.walmart && !counts.costco && !counts.amazon) return counts;
  console.log(gapFillLine(orders, plan));

  if (plan.walmartOrders.length) await queueOrderDetails('SYNC_WALMART_ORDER', uid, plan.walmartOrders);
  if (plan.costcoOrders.length) await queueCostcoDetails(uid, plan.costcoOrders);
  kickSidecarPoll();
  return counts;
}

// Cancellation emails for orders in the tracker. A whole-order cancellation
// cancels the order the way its Cancel button does and releases the group
// units it held; one that was already cancelled only has its leftover links
// released. Locked orders wait for a person; so do partial cancellations, after
// the one line they name (when they name exactly one) has its units released.
// Returns the email ids that are done with.
type PartialOrder = { id: number; orderNumber: string | null; cost: number; notes: string | null };

/** Who and when, for the cancel record. A package the carrier brought back says nothing about a store's limits. */
const emailCancelLog = (c: CancelEmail): CancelLog => ({ source: 'email', by: c.undeliverable ? 'carrier' : c.by ?? 'unknown', at: cancelDate(c.date) });

/**
 * A partial cancel that names exactly one linked line: that line's link loses
 * the cancelled units and the dated order note records it (the note is also
 * what stops a re-read email applying twice). The order's cost is left for a
 * person. Then the group side: BG is reduced, and BFMR cancelled only for a
 * whole reserve id that is this order's alone. Returns null when the email is
 * ambiguous (nothing changed), 'already' when this email, or its cancel/refund twin, was applied before.
 */
async function applyPartialCancel(o: PartialOrder, c: CancelEmail, uid: number, enabled: boolean): Promise<CancelNote | 'already' | null> {
  const [bg, bfmr, bigsky] = await Promise.all([
    prisma.orderCommitmentLink.findMany({ where: { orderId: o.id }, select: { id: true, quantity: true, commitmentId: true, commitment: { select: { dealTitle: true } } } }),
    prisma.orderBfmrLink.findMany({ where: { orderId: o.id }, select: { id: true, quantity: true, reservationId: true, reservation: { select: { reserveId: true, itemName: true, dealTitle: true } } } }),
    prisma.orderBigSkyLink.findMany({ where: { orderId: o.id }, select: { id: true, quantity: true, commitmentId: true, commitment: { select: { itemName: true } } } }),
  ]);
  const lines: PartialLine[] = [
    ...bg.map(l => ({ group: 'BuyingGroup' as const, linkId: l.id, name: l.commitment.dealTitle, quantity: l.quantity, targetId: l.commitmentId })),
    ...bfmr.map(l => ({ group: 'BFMR' as const, linkId: l.id, name: l.reservation.itemName ?? l.reservation.dealTitle ?? '', quantity: l.quantity, targetId: l.reservationId })),
    ...bigsky.map(l => ({ group: 'BigSky' as const, linkId: l.id, name: l.commitment.itemName, quantity: l.quantity, targetId: l.commitmentId })),
  ];
  const plan = planPartialCancel(c.item, lines);
  if (plan.kind === 'hold') return null;
  const { line, units } = plan;
  const item = cancelledItem(c.item)!.name;
  // The note is the only marker against applying a re-read email twice, so it needs the email's own date:
  // today's date would differ on a later run and the same cancel would be applied again.
  const when = new Date(c.date ?? '');
  if (!c.date || Number.isNaN(when.getTime())) return null;
  const day = when.toISOString().slice(0, 10);
  // An undeliverable package's two emails differ in amount and maybe day: its note is matched without them.
  const note = c.undeliverable ? undeliverableNoteLine(day, units, item) : partialNoteLine(day, units, item, c.amount, !!c.refund);
  // This email read again: its own note is there.
  const repeat = c.undeliverable ? undeliverableNoted(o.notes, units, item) : (o.notes ?? '').split('\n').some(l => l.trim() === note);
  // The "item cancelled" email and the later refund email are one cancel, and the refund email may give another day, amount or
  // unit count. So a refund email for an item a partial cancel already took off changes nothing, and neither does a cancel email
  // for an item a refund email took off (it may be that same cancel): a person looks. Two cancel emails are two cancels.
  if (repeat || partialItemNoted(o.notes, item, !c.refund)) return 'already';

  // Read the BFMR side before the link is cut.
  let bfmrPlan: BfmrCancelPlan | undefined;
  if (line.group === 'BFMR') {
    const reserveId = bfmr.find(l => l.id === line.linkId)?.reservation.reserveId ?? null;
    bfmrPlan = planBfmrPartial(o, reserveId, units, c.amount, await bfmrLinesFor(o.id, uid));
  }

  await prisma.$transaction(async tx => {
    const changed = await cutPartialLink(tx, line, units);
    if (changed !== 1) throw new Error('link changed under the cancel');
    const cur = await tx.order.findUnique({ where: { id: o.id }, select: { notes: true } });
    await tx.order.update({ where: { id: o.id }, data: { notes: addLine(cur?.notes, note) } });
    await logCancel(tx, { id: o.id, userId: uid, platform: c.platform, itemDescription: item }, [{ group: line.group, name: line.name, quantity: units, ...(line.group === 'BuyingGroup' ? { commitmentId: line.targetId } : {}) }], emailCancelLog(c), { item, units });
  });
  if (line.quantity - units <= 0) await refreshDeadline(o.id);

  const groupLines: string[] = [];
  if (line.group === 'BuyingGroup') {
    groupLines.push(...await bgReduceLines(uid, [{ group: 'BuyingGroup', name: line.name, quantity: units, commitmentId: line.targetId }], enabled, undefined, { orderId: o.id, source: 'auto' }));
  } else if (line.group === 'BFMR' && bfmrPlan) {
    if (bfmrPlan.cancel.length && !enabled) {
      groupLines.push('BFMR: would cancel the reservation (setting off)');
    } else {
      const r = await cancelOnBfmr(o.id, uid, bfmrPlan, { wholeOrder: false });
      if (r.cancelled) groupLines.push(`BFMR: cancelled ${r.cancelled} reservation${r.cancelled === 1 ? '' : 's'}`);
      if (r.left.length) groupLines.push(`BFMR: left open (${[...new Set(r.left)].join('; ')}). Cancel it there if needed`);
    }
  }
  console.log(`[email-auto-cancel] partial applied group=${line.group} units=${units} user=${uid}`);
  return { platform: c.platform, orderId: o.id, wasCost: null, released: [{ group: line.group, name: line.name, quantity: units }], partial: { units, item }, groupLines, ...(c.undeliverable ? { undeliverable: true } : {}) };
}

/** Delete the return rows an earlier read of the undeliverable refund email made on this order (see lib/amazonReturnEvent.ts). */
async function dropUndeliverableReturns(orderId: number, orderNumber: string | null): Promise<void> {
  if (!orderNumber) return;
  const n = await deleteUndeliverableReturns(orderId, digitsOf(orderNumber));
  if (n) console.log(`[email-auto-cancel] removed ${n} return row(s) read from an undeliverable refund`);
}

/**
 * Walmart refund emails about a return: an open return on the order is marked refunded, or a refunded one is made.
 * Safe on every poll (planReturnRefund). Returns the ids of emails acted on; the rest stay in the inbox.
 */
async function applyRefunds(refunds: RefundEmail[], held: HeldEmail[]): Promise<string[]> {
  const done: string[] = [];
  const notes = new Map<number, { orderId: number; amount: number; created: boolean }[]>();
  for (const r of refunds) {
    let action: RefundAction = 'held';
    let orderId: number | undefined;
    try {
      const rows = await prisma.order.findMany({
        where: { userId: r.userId, platform: 'Walmart', orderNumber: { not: null } },
        select: { id: true, orderNumber: true, cancelled: true, itemDescription: true, cost: true },
      });
      const o = rows.filter(x => digitsOf(x.orderNumber) === r.order).sort((a, b) => Number(a.cancelled) - Number(b.cancelled))[0];
      orderId = o?.id;
      if (o) {
        const returns = await prisma.orderReturn.findMany({
          where: { orderId: o.id }, select: { id: true, status: true, refundAmount: true, externalKey: true, notes: true, itemName: true, quantity: true }, orderBy: { id: 'asc' },
        });
        // Units the order holds: its link lines, or one when it has none. A new return is made only on a one-unit order.
        const lineQtys = [
          ...(await (await import('@/lib/orderReturns')).getReturnableLines(o.id)).filter(l => l.key !== 'order').map(l => l.quantity),
          ...(await prisma.orderBigSkyLink.findMany({ where: { orderId: o.id }, select: { quantity: true } })).map(l => l.quantity),
        ];
        const plan = planReturnRefund(r, returns, lineQtys.length ? lineQtys.reduce((a, b) => a + b, 0) : 1, o.cost);
        const at = r.date ? new Date(r.date) : new Date();
        // The sale price follows the returns through recalcAfterReturnChange (lib/orderReturns.ts): an order with no BFMR or
        // BG link, BigSky-linked or not, is zeroed only once its returns cover every unit.
        if (plan.kind === 'noop' || plan.kind === 'duplicate') {
          action = 'duplicate';
          done.push(r.id);
        } else if (plan.kind === 'mark') {
          await returnDeps.update(plan.id, { status: 'refunded', refundAmount: r.amount, refundedAt: at, notes: plan.notes });
          await returnDeps.changed(o.id);
          notes.set(r.userId, [...(notes.get(r.userId) ?? []), { orderId: o.id, amount: r.amount, created: false }]);
          action = 'return_refunded';
          done.push(r.id);
        } else if (plan.kind === 'create' && (await (await import('@/lib/orderReturns')).getReturnableLines(o.id)).length <= 1) {
          // An order with several lines: the return would not sit on one of them and would write nothing off, so a person places it.
          await returnDeps.create(o.id, refundKey(r.messageId), r.item || (isUselessDescription(o.itemDescription) ? 'Walmart order' : String(o.itemDescription)), { status: 'refunded', refundAmount: r.amount, refundedAt: at, quantity: 1, source: 'email' });
          await returnDeps.changed(o.id);
          notes.set(r.userId, [...(notes.get(r.userId) ?? []), { orderId: o.id, amount: r.amount, created: true }]);
          action = 'return_created';
          done.push(r.id);
        }
      }
    } catch (e) {
      // Left in the inbox; the next run tries again.
      console.error(`[email-refund] failed for user ${r.userId}:`, String(e).slice(0, 160));
      action = 'held';
    }
    if (!done.includes(r.id)) held.push({ id: r.id, userId: r.userId, platform: r.platform, kind: 'refund', reason: 'needs-review', refund: 'return' });
    console.log(refundLine('return', action, orderId, r.userId));
  }
  for (const [uid, list] of notes) await notify([uid], refundNoteText(list)).catch(() => undefined);
  return done;
}

async function applyCancels(cancels: CancelEmail[], held: HeldEmail[], acted: ReadonlySet<string>): Promise<{ done: string[]; filled: CancelEmail[]; short: string[] }> {
  const done: string[] = [];
  const filled: CancelEmail[] = [];
  const short: string[] = [];
  const byUser = new Map<number, CancelEmail[]>();
  for (const c of cancels) byUser.set(c.userId, [...(byUser.get(c.userId) ?? []), c]);
  for (const [uid, list] of byUser) {
    const wanted = new Set(list.map(c => c.order));
    const rows = await prisma.order.findMany({
      where: { userId: uid, orderNumber: { not: null } },
      select: { id: true, orderNumber: true, cost: true, cancelled: true, locked: true, itemDescription: true, notes: true, platform: true },
    });
    const byNumber = new Map<string, (typeof rows)[number]>();
    const walmartByNumber = new Map<string, (typeof rows)[number]>();
    for (const o of rows) {
      const d = digitsOf(o.orderNumber);
      // Prefer the live order when a number appears twice.
      if (wanted.has(d) && (!byNumber.has(d) || byNumber.get(d)!.cancelled)) byNumber.set(d, o);
      if (wanted.has(d) && o.platform === 'Walmart' && (!walmartByNumber.has(d) || walmartByNumber.get(d)!.cancelled)) walmartByNumber.set(d, o);
    }
    const notes: CancelNote[] = [];
    const reduceOn = cancelReduceOn((await getSetting(uid, CANCEL_REDUCE_KEY))?.value);
    const select = { id: true, orderNumber: true, cost: true, cancelled: true, locked: true, itemDescription: true, notes: true, platform: true } as const;
    for (const email of list) {
      // A Walmart refund email only ever acts on a Walmart order.
      const found = (email.refund ? walmartByNumber : byNumber).get(email.order);
      // Read again for each email: an earlier email this run may have cancelled the order or noted a partial cancel, and the
      // note is what stops its twin (the item-cancelled email and its refund email in one poll) cutting the links again.
      const o = found ? (await prisma.order.findUnique({ where: { id: found.id }, select })) ?? undefined : undefined;
      // An undeliverable item that is all the order holds cancels the whole order; otherwise it is a partial cancel.
      const c: CancelEmail = email.undeliverable && !email.whole && undeliverableIsWholeOrder(email.item, o?.itemDescription) ? { ...email, whole: true }
        // Its amount was once below the order's cost: still a partial cancel after a person lowers the cost to what is left.
        // So is a refund email on that order: it has its own id, and may be the first cancel's own refund.
        : acted.has(SHORT + email.id) || (email.refund && o && acted.has(shortOrder(o.id))) ? { ...email, partial: true } : email;
      const action = cancelAction(c, o);
      if (action === 'partial-cancel' && o && c.amount > 0 && c.amount < o.cost - 1 && !acted.has(SHORT + c.id)) short.push(SHORT + c.id, shortOrder(o.id));
      console.log(`[email-auto-cancel] platform=${c.platform} action=${action} user=${uid}`);
      // A Walmart refund read as a cancel: a second cancel-type refund on an order already cancelled is not acted on again.
      if (c.refund && action === 'already-cancelled') {
        held.push({ id: c.id, userId: uid, platform: c.platform, kind: 'refund', reason: 'needs-review', refund: 'not_delivered_or_cancelled' });
        console.log(refundLine('not_delivered_or_cancelled', 'held', o?.id, uid));
        continue;
      }
      let refundAction: RefundAction = 'held';
      try {
        // A cancelled order never got its item from an order email: take it from this one. A real description is never replaced.
        // Only for a cancel this run acts on, and never on a locked order.
        if (o && c.item && cancelFillsItem(action, o, c.item)) {
          await prisma.order.updateMany({ where: { id: o.id, OR: [{ itemDescription: null }, { itemDescription: o.itemDescription }] }, data: { itemDescription: c.item } });
        }
        if (action === 'cancel' && o) {
          // Read the BFMR side before the cancel drops the links.
          const bfmrPlan = planBfmrCancel(o, await bfmrLinesFor(o.id, uid));
          const res = await cancelLiveOrder(o.id, uid, { total: c.amount, log: emailCancelLog(c) });
          if (!res) {
            // Cancelled or locked since it was read (another run, or by hand): nothing is changed. A cancelled order is
            // done; a locked one waits like any locked order.
            const now = await prisma.order.findUnique({ where: { id: o.id }, select: { cancelled: true, userEditedFields: true } });
            console.log(`[email-auto-cancel] platform=${c.platform} action=skipped-${now?.cancelled ? 'already-cancelled' : 'locked'} user=${uid}`);
            if (now?.cancelled || now?.userEditedFields?.includes(`"${UNCANCELLED_FIELD}"`)) done.push(c.id);
            else held.push({ id: c.id, userId: uid, platform: c.platform, kind: 'cancelled', reason: 'locked-order' });
            continue;
          }
          const { released } = res;
          if (c.undeliverable) await dropUndeliverableReturns(o.id, o.orderNumber);
          const bfmr = released.some(r => r.group === 'BFMR') ? await cancelOnBfmr(o.id, uid, bfmrPlan) : undefined;
          notes.push({ platform: c.platform, orderId: o.id, wasCost: o.cost, released, bfmr, groupLines: await bgReduceLines(uid, released, reduceOn, undefined, { orderId: o.id, source: 'auto' }), ...(c.undeliverable ? { undeliverable: true } : {}) });
          done.push(c.id);
          filled.push(c);
          refundAction = 'cancelled';
        } else if (action === 'already-cancelled' && o) {
          const released = await releaseCancelledOrder(o.id);
          // An order the first undeliverable email already cancelled: the refund email's return row (if an older read made one) goes too.
          if (c.undeliverable) await dropUndeliverableReturns(o.id, o.orderNumber);
          if (released.length) notes.push({ platform: c.platform, orderId: o.id, wasCost: null, released, groupLines: await bgReduceLines(uid, released, reduceOn, undefined, { orderId: o.id, source: 'auto' }) });
          // Keep the real total visible on an order cancelled before it was recorded.
          // Only when the cancel is the whole order: a partial amount is not its total.
          if (cancelWritesTotal(c, o) && !hasCancelledTotal(o.notes)) await prisma.order.update({ where: { id: o.id }, data: { notes: withCancelledTotal(o.notes, c.amount) } });
          done.push(c.id);
          filled.push(c);
        } else if (action === 'partial-cancel' && o && !o.locked) {
          // Stays flagged either way: the order's cost is for a person to fix.
          const res = await applyPartialCancel(o, c, uid, reduceOn);
          if (res && res !== 'already') notes.push(res);
          // 'already': this run reduced nothing, so the alert must not say the links were reduced. Only 'already' and
          // applied holds are marked acted; a null (no BG link yet, no date) is tried again next run.
          held.push({ id: c.id, userId: uid, platform: c.platform, kind: 'cancelled', reason: res === 'already' ? 'partial-cancel-already' : res ? 'partial-cancel-applied' : 'partial-cancel' });
          if (res && res !== 'already') refundAction = 'partial';
        } else {
          held.push({ id: c.id, userId: uid, platform: c.platform, kind: 'cancelled', reason: action === 'cancel' || action === 'already-cancelled' ? 'no-matching-order' : action });
        }
      } catch (e) {
        // Left in the inbox; the next run tries again.
        console.error(`[email-auto-cancel] failed for user ${uid}:`, String(e).slice(0, 160));
        refundAction = 'held';
      }
      if (c.refund) console.log(refundLine('not_delivered_or_cancelled', refundAction, o?.id, uid));
    }
    if (notes.length) await notify([uid], cancelNoteText(notes));
  }
  return { done, filled, short };
}

// Delay notices ("Your delivery is delayed", "Delivery estimate update"): a
// dated note on the matching order. Nothing needs a person, so no alert; a
// repeat of the same note changes nothing.
async function applyDelays(delays: DelayEmail[]): Promise<string[]> {
  const done: string[] = [];
  const byUser = new Map<number, DelayEmail[]>();
  for (const d of delays) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
  for (const [uid, list] of byUser) {
    const wanted = new Set(list.map(d => d.order));
    const rows = await prisma.order.findMany({ where: { userId: uid, orderNumber: { not: null } }, select: { id: true, orderNumber: true, notes: true, cancelled: true, locked: true } });
    const byNumber = new Map<string, (typeof rows)[number]>();
    for (const o of rows) {
      const n = digitsOf(o.orderNumber);
      if (wanted.has(n) && (!byNumber.has(n) || byNumber.get(n)!.cancelled)) byNumber.set(n, o);
    }
    for (const d of list) {
      const o = byNumber.get(d.order);
      try {
        const action = delayAction(o);
        // No order yet: the email stays in the inbox (the plan flags it if the order never shows up).
        if (!o || action === 'no-order') {
          console.log(`[email-delay] platform=${d.platform} noted=0 order=missing user=${uid}`);
          continue;
        }
        if (action === 'note') {
          const next = withDelayNote(o.notes, d.date, d.estimate);
          if (next !== (o.notes ?? '').trim()) await prisma.order.update({ where: { id: o.id }, data: { notes: next } });
        }
        // A cancelled or locked order gets no delay note; either way the email is handled.
        console.log(`[email-delay] platform=${d.platform} noted=${action === 'note' ? 1 : 0} user=${uid}`);
        done.push(d.id);
      } catch (e) {
        console.error(`[email-delay] failed for user ${uid}:`, String(e).slice(0, 160));
      }
    }
  }
  return done;
}

// Amazon "Shipping address updated": the order's new ship-to, and the buyer (group) that address belongs to (see
// addressUpdateBuyer). Cost and notes stay as they are. A cancelled or locked order is left
// alone; either way the email is handled. No order yet: it stays in the inbox.
async function applyAddressUpdates(updates: AddressUpdateEmail[]): Promise<string[]> {
  const done: string[] = [];
  const rules = await prisma.shippingRule.findMany({ select: { pattern: true, buyerId: true } });
  for (const u of updates) {
    try {
      const rows = await prisma.order.findMany({
        where: { userId: u.userId, orderNumber: { not: null } },
        select: { id: true, orderNumber: true, cancelled: true, locked: true, buyerId: true },
      });
      const matches = rows.filter(r => digitsOf(r.orderNumber) === u.order);
      const o = matches.find(r => !r.cancelled) ?? matches[0];
      const action = delayAction(o);
      if (!o || action === 'no-order') { console.log('[email-address] platform=%s updated=0 order=missing user=%d', u.platform, u.userId); continue; }
      const buyerId = addressUpdateBuyer(o, u.address, rules);
      if (action === 'note') await prisma.order.update({ where: { id: o.id }, data: { shippingAddress: u.address, buyerId } });
      console.log('[email-address] platform=%s updated=%d buyer_changed=%d user=%d', u.platform, action === 'note' ? 1 : 0, action === 'note' && buyerId !== o.buyerId ? 1 : 0, u.userId);
      done.push(u.id);
    } catch (e) {
      console.error('[email-address] failed for user %d: %s', u.userId, String(e).slice(0, 160));
    }
  }
  return done;
}

// BuyingGroup "Deal Expired" notices: mark the commitment expired (or cut the
// split original back to what was received). Unmatched ones wait for the next
// BuyingGroup sync, then are flagged.
async function applyBgExpiries(expiries: BgExpiryEmail[], held: HeldEmail[]): Promise<string[]> {
  const done: string[] = [];
  for (const e of expiries) {
    try {
      const ids = [e.expiredId, ...(e.originalId ? [e.originalId] : [])];
      const rows: CommitmentRow[] = await prisma.buyingGroupCommitment.findMany({
        where: { userId: e.userId, commitmentId: { in: ids } },
        select: { id: true, commitmentId: true, status: true, count: true, price: true },
      });
      const action = planCommitmentExpiry(e, rows);
      if (action.kind === 'expire') await prisma.buyingGroupCommitment.update({ where: { id: action.id }, data: { status: EXPIRED } });
      else if (action.kind === 'shrink') await prisma.buyingGroupCommitment.update({ where: { id: action.id }, data: { count: action.count, total: action.total } });
      console.log(`[email-bg-expiry] action=${action.kind} user=${e.userId}`);
      if (action.kind === 'none') held.push({ id: e.id, userId: e.userId, platform: 'BuyingGroup', kind: 'other', reason: 'no-commitment' });
      else done.push(e.id);
    } catch (err) {
      console.error(`[email-bg-expiry] failed for user ${e.userId}:`, String(err).slice(0, 160));
    }
  }
  return done;
}

// BuyingGroup "Commitment Price Change Scheduled" notices. When the commitment
// already has the new price (the commitment sync got there first), its orders
// are re-priced now. Otherwise the change is kept on the commitment and the
// user gets a heads-up of what it will do; checkDuePriceChanges asks for a
// commitment sync once it is due, and the sync does the re-pricing.
async function applyBgPriceChanges(changes: BgPriceChangeEmail[], held: HeldEmail[]): Promise<string[]> {
  const done: string[] = [];
  for (const c of changes) {
    try {
      const row = await prisma.buyingGroupCommitment.findUnique({
        where: { userId_commitmentId: { userId: c.userId, commitmentId: c.commitmentId } },
        select: { id: true, commitmentId: true, price: true, commission: true },
      });
      if (!row) {
        console.log(`[email-bg-price] action=none user=${c.userId}`);
        held.push({ id: c.id, userId: c.userId, platform: 'BuyingGroup', kind: 'other', reason: 'no-commitment' });
        continue;
      }
      const cur = { price: row.price, commission: row.commission };
      const to = termsAfter(c, cur);
      if (sameTerms(cur, to)) {
        const day = (c.effectiveAt ?? c.date).slice(0, 10);
        const results = await repriceCommitmentOrders(row.id, row.commitmentId, to, day);
        await prisma.buyingGroupCommitment.update({ where: { id: row.id }, data: { pendingPrice: null, pendingCommission: null, pendingAt: null } });
        if (worthTelling(results)) await notifyPriceChange(c.userId, row.commitmentId, null, to, c.when, results, false);
        console.log(`[email-bg-price] action=reprice user=${c.userId}`);
      } else {
        await prisma.buyingGroupCommitment.update({
          where: { id: row.id },
          data: { pendingPrice: to.price, pendingCommission: to.commission, pendingAt: new Date(c.effectiveAt ?? Date.now()) },
        });
        const results = await previewCommitmentReprice(row.id, cur, to);
        if (worthTelling(results)) await notifyPriceChange(c.userId, row.commitmentId, cur, to, c.when, results, true);
        console.log(`[email-bg-price] action=pending user=${c.userId}`);
      }
      done.push(c.id);
    } catch (err) {
      console.error(`[email-bg-price] failed for user ${c.userId}:`, String(err).slice(0, 160));
    }
  }
  return done;
}

const PRICE_SYNC_KEY = 'bg_price_change_sync_at';
const PRICE_SYNC_EVERY_MS = 60 * 60 * 1000;
/** How long after its time a scheduled change may still not show in BuyingGroup's API before it is dropped. */
const PRICE_CHANGE_GIVE_UP_MS = 24 * 60 * 60 * 1000;

// Scheduled price changes that are due: ask for that user's commitment sync
// (at most hourly), which re-prices the orders once BuyingGroup shows the new
// price. A change BuyingGroup still doesn't show a day later is dropped, and
// the user is told the orders kept their price.
async function checkDuePriceChanges(): Promise<void> {
  const now = Date.now();
  const due = await prisma.buyingGroupCommitment.findMany({
    where: { pendingAt: { lte: new Date(now) } },
    select: { id: true, userId: true, commitmentId: true, pendingAt: true },
  });
  const byUser = new Map<number, typeof due>();
  for (const d of due) if (d.userId != null) byUser.set(d.userId, [...(byUser.get(d.userId) ?? []), d]);
  for (const [uid, rows] of byUser) {
    const stale = rows.filter(r => r.pendingAt && now - r.pendingAt.getTime() > PRICE_CHANGE_GIVE_UP_MS);
    if (stale.length) {
      await prisma.buyingGroupCommitment.updateMany({ where: { id: { in: stale.map(r => r.id) } }, data: { pendingPrice: null, pendingCommission: null, pendingAt: null } });
      console.log(`[email-bg-price] dropped=${stale.length} user=${uid}`);
      await notify([uid], `BuyingGroup still shows the old price a day after the change was due on ${stale.map(r => r.commitmentId).join(', ')}. Sale prices were left as they were: check My Commitments.`);
    }
    if (rows.length === stale.length) continue;
    const last = Date.parse((await getSetting(uid, PRICE_SYNC_KEY))?.value ?? '');
    if (Number.isFinite(last) && now - last < PRICE_SYNC_EVERY_MS) continue;
    await upsertSetting(uid, PRICE_SYNC_KEY, new Date(now).toISOString());
    await loopbackPost('/api/buyinggroup/sync-commitments', uid)
      .catch(e => console.warn(`[email-bg-price] commitment sync failed for user ${uid}:`, String(e).slice(0, 160)));
  }
}

const BACKFILL_KEY = 'email_cancelled_backfill_done';
const backfillState = { ran: false };

// One-time (per install) pass for cancelled orders from the last 7 days that
// have no item: re-read their emails from the worker's archive through the same
// parser and fill what is blank; whatever is still missing queues the per-order
// page read. The archive keeps mail 7 days, so this only helps while it can.
async function backfillCancelled(cf: CloudflareCreds): Promise<void> {
  const now = Date.now();
  await runBackfillOnce(
    backfillState,
    async () => !!(await getSetting(null, BACKFILL_KEY))?.value,
    () => backfillCancelledWork(cf, now),
    async () => { await upsertSetting(null, BACKFILL_KEY, new Date(now).toISOString()); },
  );
}

// Returns true when the archive read succeeded (so the backfill counts as done).
// One-time pass over the 7-day archive for Costco eGift delivery emails that arrived before the
// ingest shipped. Safe to repeat (the ingest is idempotent per order); marked done once the archive read worked.
const egiftBackfillState = { ran: false };
async function backfillEgiftLinks(cf: CloudflareCreds): Promise<void> {
  await runBackfillOnce(
    egiftBackfillState,
    async () => !!(await getSetting(null, EGIFT_BACKFILL_KEY))?.value,
    async () => {
      const r = await backfillEgiftFromArchive(cf, ingestEgiftEmails);
      console.log(egiftBackfillLine(r));
      return r.ok;
    },
    async () => { await upsertSetting(null, EGIFT_BACKFILL_KEY, new Date().toISOString()); },
  );
}

async function backfillCancelledWork(cf: CloudflareCreds, now: number): Promise<boolean> {
  const rows = await prisma.order.findMany({
    where: { cancelled: true, orderNumber: { not: null }, createdAt: { gte: new Date(now - 7 * 24 * 60 * 60 * 1000) } },
    select: { id: true, userId: true, platform: true, orderNumber: true, itemDescription: true, shippingAddress: true, cancelled: true, createdAt: true },
  });
  const targets = backfillTargets(rows, now);
  let archived = 0;
  let filled = 0;
  let queued = 0;
  let archiveOk = true;
  if (targets.length) {
    let emails: Awaited<ReturnType<typeof fetchCloudflareOrderEmails>> = [];
    try {
      emails = await fetchCloudflareOrderEmails(cf, undefined, { area: '/archive' });
    } catch (e) {
      archiveOk = false;
      console.error('[cancelled-backfill] archive read failed:', String(e).slice(0, 160));
    }
    archived = emails.length;
    for (const f of fillsFromArchive(targets, emails)) {
      const t = targets.find(x => x.id === f.orderId)!;
      // Only blanks, and only a cancelled order (cancelOrder locks it itself).
      if (f.item) await prisma.order.updateMany({ where: { id: f.orderId, cancelled: true, OR: [{ itemDescription: null }, { itemDescription: t.itemDescription }] }, data: { itemDescription: f.item } });
      if (f.address) await prisma.order.updateMany({ where: { id: f.orderId, cancelled: true, OR: [{ shippingAddress: null }, { shippingAddress: '' }] }, data: { shippingAddress: f.address } });
      filled++;
    }
    // Item, card and address the archive could not give: the page read, for the sidecar's account.
    const sidecarUser = trackingUserId();
    const mine = new Set(targets.filter(t => t.userId === sidecarUser).map(t => backfillDigits(t.orderNumber)));
    if (mine.size) {
      const before = await prisma.extensionCommand.count({ where: { type: 'SYNC_WALMART_ORDER', targetBrowser: 'sidecar', status: 'pending' } });
      await fillGaps({ inputs: [], ids: [], noTotal: 0 }, sidecarUser, mine);
      queued = Math.max(0, (await prisma.extensionCommand.count({ where: { type: 'SYNC_WALMART_ORDER', targetBrowser: 'sidecar', status: 'pending' } })) - before);
    }
  }
  console.log(backfillLine({ targets: targets.length, archived, filled, queued }));
  return archiveOk;
}

/**
 * BuyingGroup receipt emails: run the receipt sync now (at most once per
 * debounce window) and delete the emails only after it succeeded. A failed
 * sync keeps them for the next poll and alerts once per receipt. A receipt
 * whose tracking matches no order alerts once, then the email is deleted.
 * Returns the ids that are done with.
 */
async function handleBgReceipts(receipts: BgReceiptEmail[], allUserIds: number[]): Promise<string[]> {
  if (!receipts.length) return [];
  const now = Date.now();
  if (!shouldRunReceiptSync(now, lastReceiptSyncAt) || now < receiptFail.retryAt) return [];
  lastReceiptSyncAt = now;
  let summary: ReceiptSyncSummary = { failed: 1, synced: 0, failedUserIds: [] };
  try {
    summary = await runBgReceiptSync();
    // Auto payment request after a receipt (off unless BG_AUTO_PAYOUT is set).
    try { await runBgAutoPayout(); } catch (e) { console.warn('[bg-payout] step failed:', String(e).slice(0, 80)); }
    // A receipt is when BG sets the final commission: check it against the earned tier now, not at the next 6 h sync.
    for (const uid of allUserIds) {
      try { if (await isBgConfigured(uid)) await syncBgCommitments(uid); } catch (e) { console.warn('[bg-receipt-email] commitment sync failed:', String(e).slice(0, 80)); }
    }
  } catch (e) {
    console.error('[bg-receipt-email] sync threw:', String(e).slice(0, 160));
  }
  const outcome = receiptSyncOutcome(summary);
  const ok = outcome !== 'failed';
  // One user's broken login (failed sync) or an expired session awaiting a browser login: the run is not treated as
  // failed for them (lib/bgSync.ts), but the person still needs the same nudge to fix their login. Both, throttled.
  const failing = dueUserFailAlerts([...summary.failedUserIds, ...(summary.expiredUserIds ?? [])], userFailAlertAt, now);
  for (const uid of failing) userFailAlertAt.set(uid, now);
  if (failing.length) await notify(failing, userSyncFailText());
  // Nothing synced and nothing failed: keep the emails for the next poll, no back-off, no give-up.
  if (outcome === 'idle') return [];
  const alerted = await alertedIds();
  const newAlerts: string[] = [];
  let gaveUp = false;
  if (!ok) {
    // Back off, and after repeated failures alert and delete the emails.
    const plan = planReceiptFailure(receipts, alerted, receiptFail, now, summary.failedUserIds);
    receiptFail = plan.state;
    gaveUp = plan.giveUp;
    console.log(`[bg-receipt-email] sync failed receipts=${receipts.length} alerts=${plan.newKeys.length} giveUp=${gaveUp}`);
    for (const n of plan.notices) await notify(n.to === 'all' ? allUserIds : n.to, n.text);
    newAlerts.push(...plan.newKeys);
  } else {
    receiptFail = NO_RECEIPT_FAILURES;
    const rows = await prisma.order.findMany({ where: { trackingNumbers: { not: null } }, select: { trackingNumbers: true } });
    const none = unmatchedReceipts(receipts.filter(r => !r.receiptId.startsWith('DS-')), rows.map(r => r.trackingNumbers ?? ''));
    const fresh = freshAlerts(none, alerted, 'nomatch');
    console.log(`[bg-receipt-email] synced receipts=${receipts.length} noMatch=${none.length} alerts=${fresh.length}`);
    if (fresh.length) await notify(allUserIds, receiptAlertText('nomatch', fresh.map(r => r.receiptId)));
    newAlerts.push(...fresh.map(r => alertKey('nomatch', r.receiptId)));
  }
  if (newAlerts.length) await upsertSetting(null, ALERTED_KEY, JSON.stringify([...alerted, ...newAlerts].slice(-ALERTED_MAX)));
  return ok || gaveUp ? receipts.map(r => r.id) : [];
}

// Unrecognized mail (null in the cache) goes to the local model for a recommendation. Off by default and never
// touches the mail. Last in the run, with a 60 s budget, so a queue that is down cannot delay an order import.
async function triageUnknown(cf: CloudflareCreds): Promise<void> {
  // Kinds of buying-group mail no parser reads are reported to the queue (off unless configured): counts and shapes only.
  for (const line of await reportUnparsed(unparsed, 'order-email').catch(() => [])) console.log(line);
  for (const line of await reportUnparsed(unconfirmedCancel, 'order-email').catch(() => [])) console.log(line);
  await runInboxTriage(cf, cache, { maxSubmit: 10, maxPoll: 20, budgetMs: 60_000 }).catch(e => console.error('[inbox-triage] failed:', String(e).slice(0, 160)));
  // Mail the importer acted on is checked by a local model afterwards: records only, its own time budget.
  await runEmailCrossCheck(cf, { maxSubmit: 10, maxPoll: 20, budgetMs: 30_000 }).catch(e => console.error('[email-crosscheck] failed:', String(e).slice(0, 160)));
}

export type AutoImportResult = { pulled: number; imported: Record<number, Record<string, number>>; held: number; removed: number };

type EvidenceOrder = { userId: number | null; orderNumber: string | null; cancelled: boolean; cost: number; trackingNumbers: string | null };

/**
 * What the database knows about the orders that held cancel emails name (planAutoImport settles them with resolveHeldCancel):
 * the order's cost, whether it is cancelled, and the latest carrier ship and delivery times of its tracking numbers. Keyed
 * "userId:digits"; a number two of the user's orders share is left out (the email can't say which one it means).
 */
async function heldCancelEvidence(emails: readonly ParsedEmailOrder[], orders: readonly EvidenceOrder[]): Promise<Map<string, OrderEvidence>> {
  const wanted = new Set(emails.filter(e => e.kind === 'cancelled' && e.cancel?.confirmed === false).map(e => digitsOf(e.orderNumber)).filter(Boolean));
  const out = new Map<string, OrderEvidence>();
  if (!wanted.size) return out;
  const byKey = new Map<string, EvidenceOrder[]>();
  for (const o of orders) {
    const d = digitsOf(o.orderNumber);
    if (o.userId == null || !wanted.has(d)) continue;
    byKey.set(`${o.userId}:${d}`, [...(byKey.get(`${o.userId}:${d}`) ?? []), o]);
  }
  const single = [...byKey].filter(([, list]) => list.length === 1).map(([key, [o]]) => ({ key, o, userId: o.userId as number, tracking: String(o.trackingNumbers ?? '').split(',').map(carrierKey).filter(Boolean) }));
  const byUser = new Map<number, Set<string>>();
  for (const x of single) for (const t of x.tracking) byUser.set(x.userId, (byUser.get(x.userId) ?? new Set<string>()).add(t));
  const seen = new Map<string, { deliveredAt: Date | null; shippedAt: Date | null }>();
  for (const [userId, numbers] of byUser) {
    const rows = await prisma.carrierDelivery.findMany({ where: { userId, trackingNumber: { in: [...numbers] } }, select: { trackingNumber: true, deliveredAt: true, shippedAt: true } });
    for (const r of rows) seen.set(`${userId}:${r.trackingNumber}`, r);
  }
  const latest = (times: (Date | null | undefined)[]): number | null => {
    const ms = times.map(t => t?.getTime()).filter((t): t is number => t != null && Number.isFinite(t));
    return ms.length ? Math.max(...ms) : null;
  };
  for (const { key, o, userId, tracking } of single) {
    const rows = tracking.map(t => seen.get(`${userId}:${t}`));
    out.set(key, { cost: o.cost, cancelled: o.cancelled, deliveredAt: latest(rows.map(r => r?.deliveredAt)), shippedAt: latest(rows.map(r => r?.shippedAt)) });
  }
  return out;
}

/** For each user's one live Walmart order a no-reason refund email names ("userId:digits"): its total and whether a return is on file. */
async function walmartRefundFacts(emails: readonly ParsedEmailOrder[], orders: readonly (EvidenceOrder & { id: number; platform: string | null })[]): Promise<Map<string, { cost: number; hasReturn: boolean }>> {
  const wanted = new Set(emails.filter(e => e.kind === 'refund' && e.platform === 'Walmart' && e.refund?.reason === 'unknown').map(e => digitsOf(e.orderNumber)).filter(Boolean));
  const out = new Map<string, { cost: number; hasReturn: boolean }>();
  if (!wanted.size) return out;
  const byKey = new Map<string, (typeof orders)[number][]>();
  for (const o of orders) {
    const d = digitsOf(o.orderNumber);
    if (o.userId == null || !wanted.has(d) || o.platform !== 'Walmart') continue;
    byKey.set(`${o.userId}:${d}`, [...(byKey.get(`${o.userId}:${d}`) ?? []), o]);
  }
  const single = [...byKey].filter(([, list]) => list.length === 1 && !list[0].cancelled).map(([key, [o]]) => ({ key, o }));
  if (!single.length) return out;
  const withReturn = new Set((await prisma.orderReturn.findMany({ where: { orderId: { in: single.map(x => x.o.id) } }, select: { orderId: true } })).map(r => r.orderId));
  for (const { key, o } of single) out.set(key, { cost: o.cost, hasReturn: withReturn.has(o.id) });
  return out;
}

export async function runEmailAutoImport(): Promise<AutoImportResult | null> {
  if (running) return null;
  running = true;
  try {
    const [mode, toggle] = await Promise.all([getSetting(null, INBOX_MODE_KEY), getSetting(null, AUTO_IMPORT_KEY)]);
    if (mode?.value !== 'cloudflare' || toggle?.value === 'off') return null;
    const cf = await cloudflareCreds();
    if (!cf) return null;

    // Per-order fetches that finished and left something empty: one note each, ever.
    await alertCouldNotGet();

    // No cap: the listing already covers up to 5000 messages, and the cache means each is downloaded once.
    const emails = await fetchCloudflareOrderEmails(cf, undefined, {
      cache, bgReceipts: true, noise: true, limit: Infinity,
      onUnparsed: (id, m) => unparsed.add({ id, group: m.group, subject: m.subject, body: m.body, day: laDay(m.date ?? new Date()) }),
    });
    // Not tied to this run's mail: a scheduled BuyingGroup price change comes due on its own clock.
    await checkDuePriceChanges().catch(e => console.error('[email-bg-price] due check failed:', String(e).slice(0, 160)));
    // Also on its own clock (hourly inside): unlinked BG commitment units are released before BG's edit window closes.
    await runBgAutoRelease().catch(e => console.warn('[bg-auto-release] step failed:', String(e).slice(0, 80)));
    if (!emails.length) {
      // These read the 7-day archive or the DB, not this run's mail, so an empty inbox must not skip them.
      await sweepEgiftScrapes().catch(() => undefined);
      await backfillEgiftLinks(cf).catch(e => console.error('[egift-backfill] failed:', String(e).slice(0, 160)));
      await backfillCancelled(cf).catch(e => console.error('[cancelled-backfill] failed:', String(e).slice(0, 160)));
      await triageUnknown(cf);
      return { pulled: 0, imported: {}, held: 0, removed: 0 };
    }

    const [users, senderRules, shippingRules, merchants] = await Promise.all([
      prisma.user.findMany({ select: { id: true } }),
      prisma.senderRule.findMany({ select: { userId: true, pattern: true } }),
      prisma.shippingRule.findMany({ select: { userId: true, pattern: true, buyerId: true } }),
      getSetting(null, MERCHANTS_KEY),
    ]);
    const userIds = users.map(u => u.id);
    const orders = await prisma.order.findMany({ where: { userId: { in: userIds }, orderNumber: { not: null } }, select: { id: true, userId: true, orderNumber: true, platform: true, cancelled: true, cost: true, trackingNumbers: true } });
    const known = new Map<number, Set<string>>();
    const cancelledBy = cancelledOnlyNumbers(orders);
    for (const o of orders) {
      if (o.userId == null) continue;
      const set = known.get(o.userId) ?? new Set<string>();
      const d = digitsOf(o.orderNumber);
      if (d) set.add(d);
      known.set(o.userId, set);
    }
    // Only needed when BuyingGroup notices are in this batch.
    const commitmentOwners = new Map<string, number[]>();
    if (emails.some(e => e.bgPriceChange || e.bgExpiry)) {
      for (const c of await prisma.buyingGroupCommitment.findMany({ where: { userId: { not: null } }, select: { userId: true, commitmentId: true } })) {
        if (c.userId == null) continue;
        const owners = commitmentOwners.get(c.commitmentId) ?? [];
        if (!owners.includes(c.userId)) owners.push(c.userId);
        commitmentOwners.set(c.commitmentId, owners);
      }
    }

    // Held cancel emails are settled from later mail and from what the database knows about their order.
    const evidence = await heldCancelEvidence(emails, orders).catch(e => {
      console.error('[email-held-cancel] evidence read failed:', String(e).slice(0, 160));
      return new Map<string, OrderEvidence>();
    });

    const refundFacts = await walmartRefundFacts(emails, orders).catch(e => {
      console.error('[email-refund] facts read failed:', String(e).slice(0, 160));
      return new Map<string, { cost: number; hasReturn: boolean }>();
    });

    const plan = planAutoImport(emails, {
      rules: senderRules,
      onlyUserId: userIds.length === 1 ? userIds[0] : null,
      knownOrders: uid => known.get(uid) ?? new Set(),
      cancelledOrders: uid => cancelledBy.get(uid) ?? new Set(),
      shippingRules: uid => shippingRules.filter(s => s.userId === uid && s.buyerId != null) as { pattern: string; buyerId: number }[],
      learnedMerchants: parseLearnedMerchants(merchants?.value),
      commitmentOwners: id => commitmentOwners.get(id) ?? [],
      orderEvidence: (uid, order) => evidence.get(`${uid}:${order}`),
      refundFacts: (uid, order) => refundFacts.get(`${uid}:${order}`),
      now: Date.now(),
    });

    const imported: AutoImportResult['imported'] = {};
    let removed = 0;
    for (const [uid, batch] of plan.users) {
      const merged = mergeEmailImportRows(batch.inputs);
      try {
        imported[uid] = merged.rows.length ? await importAs(uid, merged.rows) : {};
      } catch (e) {
        // Leave the emails in the inbox; the next run tries again.
        console.error(`[email-auto-import] import failed for user ${uid}:`, String(e).slice(0, 200));
        continue;
      }
      // Every message the import just acted on is a cross-check candidate (shadow check, off unless email_crosscheck is on).
      if (await crossCheckOn().catch(() => false)) {
        const byId = new Map(emails.map(e => [String(e.uid), e]));
        await enqueueCrossChecks(batch.ids.flatMap(id => {
          const e = byId.get(id);
          return e && ACTED_KINDS.has(e.kind) && e.orderNumber ? [{ id, snapshot: snapshotOf(e), subject: e.subject, fromDomain: '' }] : [];
        }));
      }
      try {
        await deleteCloudflareMessages(cf, batch.ids);
        for (const id of batch.ids) cache.delete(id);
        removed += batch.ids.length;
      } catch (e) {
        // Imported but still in the inbox: the next run re-imports them, which
        // only verifies the same orders (the import matches by order number).
        console.error(`[email-auto-import] inbox delete failed for user ${uid}:`, String(e).slice(0, 200));
      }
      const c = imported[uid];
      console.log(`[email-auto-import] user=${uid} emails=${batch.ids.length} created=${c.imported ?? 0} updated=${c.updated ?? 0} verified=${c.verified ?? 0} skipped=${c.skipped ?? 0} noMatch=${c.skippedNoMatch ?? 0}${batch.noTotal ? ` noTotal=${batch.noTotal}` : ''}`);
      if (batch.noTotal) console.log(`[email-parse-miss] reason=ordered-without-total count=${batch.noTotal} user=${uid}`);
    }

    // The expected delivery days the emails gave. After the import, so an order created by an email exists; the
    // email's own date is when it was seen, and a newer sighting (a later page or email) always wins.
    if (plan.expected.length) {
      const byUser = new Map<number, ExpectedObservation[]>();
      for (const e of plan.expected) {
        const seenAt = new Date(e.date), start = new Date(`${e.start}T00:00:00Z`), end = new Date(`${e.end}T00:00:00Z`);
        byUser.set(e.userId, [...(byUser.get(e.userId) ?? []), { orderNumber: e.order, start, end, source: 'email', seenAt }]);
      }
      for (const [uid, list] of byUser) await recordExpectedDeliveries(uid, list).catch(err => console.error('[expected-delivery] email failed:', String(err).slice(0, 160)));
    }

    // Shipping and delivery emails: the merchant shipped. Sticky on the order (Order.shippedAt), after the import so an order the email created exists.
    if (plan.shipped.length) {
      const byUser = new Map<number, { order: string; date: string; platform?: string }[]>();
      for (const x of plan.shipped) byUser.set(x.userId, [...(byUser.get(x.userId) ?? []), { order: x.order, date: x.date, platform: x.platform }]);
      for (const [uid, list] of byUser) await recordShippedEmails(uid, list).catch(err => console.error('[shipped-mark] failed:', String(err).slice(0, 160)));
    }

    for (const b of plan.combined) await checkCombinedBox(b).catch(err => console.error('[combined-box] failed:', String(err).slice(0, 160)));

    // Cancel emails this code already acted on and left held: nothing is read, written or logged for them again.
    const acted = await actedIds();
    const { fresh: freshCancels, repeats } = splitActed(plan.cancels, acted);
    for (const c of repeats) plan.held.push({ id: c.id, userId: c.userId, platform: c.platform, kind: 'cancelled', reason: 'partial-cancel' });
    for (const u of plan.unconfirmedCancels) unconfirmedCancel.add({ id: u.id, group: u.platform.toLowerCase(), subject: u.subject, body: u.snippet, day: laDay(new Date(u.date)) });

    let filledCancels: CancelEmail[] = [];
    // Cancellations and PayPal receipts: the emails whose effect is written (or already
    // there) are removed from the inbox in one delete, the way cancels always were.
    const done: string[] = [];
    if (freshCancels.length) {
      const res = await applyCancels(freshCancels, plan.held, acted).catch(e => {
        console.error('[email-auto-cancel] run failed:', String(e).slice(0, 160));
        return { done: [] as string[], filled: [] as CancelEmail[], short: [] as string[] };
      });
      done.push(...res.done);
      filledCancels = res.filled;
      const freshIds = new Set(freshCancels.map(c => c.id));
      const nowActed = plan.held.filter(h => freshIds.has(h.id) && ACTED_HOLD_REASONS.has(h.reason)).map(h => h.id).concat(res.short);
      if (nowActed.length) await upsertSetting(null, ACTED_KEY, JSON.stringify([...acted, ...nowActed].slice(-ALERTED_MAX))).catch(e => console.error('[email-auto-cancel] could not record acted ids:', String(e).slice(0, 160)));
    }
    if (plan.refunds.length) {
      done.push(...await applyRefunds(plan.refunds, plan.held).catch(e => {
        console.error('[email-refund] run failed:', String(e).slice(0, 160));
        return [] as string[];
      }));
    }
    // A refund with no stated reason whose order page read as cancelled is applied; the rest wait for a read.
    done.push(...plan.refundDone);
    // Held cancel emails later mail settled: a clear cancel came after (superseded) or the order shipped (dismiss). Removed from
    // the inbox (its 7-day archive). One settled by a full refund is applied above with the other cancels.
    if (plan.resolvedCancels.length) {
      done.push(...plan.resolvedCancels.filter(c => c.outcome !== 'apply').map(c => c.id));
      const n = (o: string) => plan.resolvedCancels.filter(c => c.outcome === o).length;
      console.log(`[email-held-cancel] superseded=${n('superseded')} dismissed=${n('dismiss')} applied=${n('apply')} open=${plan.unconfirmedCancels.length}`);
    }
    if (plan.refundChecks.length) await queueRefundChecks(plan.refundChecks).catch(e => console.warn('[email-refund-check] queue failed:', String(e).slice(0, 160)));
    if (plan.payments.length) {
      done.push(...await applyPayments(prisma as unknown as PayPalDb, plan.payments, plan.held, Date.now(), { log: console.log, error: console.error }, uid => scheduleBooksReconcile(uid)).catch(e => {
        console.error('[email-auto-paypal] run failed:', String(e).slice(0, 160));
        return [] as string[];
      }));
    }
    if (done.length) {
      try {
        await deleteCloudflareMessages(cf, done);
        for (const id of done) cache.delete(id);
        removed += done.length;
      } catch (e) {
        // Still in the inbox: the next run finds the order already cancelled / already noted.
        console.error('[email-auto-cancel] inbox delete failed:', String(e).slice(0, 160));
      }
    }
    const handled = [
      ...(plan.delays.length ? await applyDelays(plan.delays).catch(e => { console.error('[email-delay] run failed:', String(e).slice(0, 160)); return [] as string[]; }) : []),
      ...(plan.addressUpdates.length ? await applyAddressUpdates(plan.addressUpdates).catch(e => { console.error('[email-address] run failed:', String(e).slice(0, 160)); return [] as string[]; }) : []),
      ...(plan.expiries.length ? await applyBgExpiries(plan.expiries, plan.held).catch(e => { console.error('[email-bg-expiry] run failed:', String(e).slice(0, 160)); return [] as string[]; }) : []),
      ...(plan.priceChanges.length ? await applyBgPriceChanges(plan.priceChanges, plan.held).catch(e => { console.error('[email-bg-price] run failed:', String(e).slice(0, 160)); return [] as string[]; }) : []),
    ];
    if (handled.length) {
      try {
        await deleteCloudflareMessages(cf, handled);
        for (const id of handled) cache.delete(id);
        removed += handled.length;
      } catch (e) {
        console.error('[email-notices] inbox delete failed:', String(e).slice(0, 160));
      }
    }
    // Mail positively known not to be an order. Apple trial codes skip the archive.
    for (const purge of [false, true]) {
      const ids = plan.noise.filter(n => n.purge === purge).map(n => n.id);
      if (!ids.length) continue;
      try {
        await deleteCloudflareMessages(cf, ids, fetch, { purge });
        for (const id of ids) cache.delete(id);
        removed += ids.length;
        console.log(`[email-noise] deleted=${ids.length} purged=${purge ? ids.length : 0}`);
      } catch (e) {
        console.error('[email-noise] inbox delete failed:', String(e).slice(0, 160));
      }
    }
    const receiptsDone = await handleBgReceipts(plan.receipts, userIds).catch(e => {
      console.error('[bg-receipt-email] failed:', String(e).slice(0, 160));
      return [] as string[];
    });
    if (receiptsDone.length) {
      try {
        await deleteCloudflareMessages(cf, receiptsDone);
        for (const id of receiptsDone) cache.delete(id);
        removed += receiptsDone.length;
      } catch (e) {
        console.error('[bg-receipt-email] inbox delete failed:', String(e).slice(0, 160));
      }
    }
    // Group payment emails stay in the inbox (re-read until every tracking number resolves), except BFMR's: those
    // run one debounced BFMR sync (it stores the payment and marks the orders paid), then count as handled.
    await recordRemittanceEmails(plan.remittances).catch(e => console.error('[group-remittance] failed:', String(e).slice(0, 160)));
    const bfmrPaid = plan.remittances.filter(r => r.remittance.group === 'bfmr').map(r => r.id);
    if (bfmrPaid.length) {
      try {
        const ran = await syncAfterBfmrPayment(async () => {
          const keys = await prisma.setting.findMany({ where: { key: 'bfmr_api_key', value: { not: '' }, userId: { in: userIds } }, select: { userId: true } });
          for (const k of keys) {
            if (k.userId != null) await loopbackPost('/api/bfmr/sync-orders', k.userId, { items: [], fetch: true })
              .catch(e => console.warn('[bfmr-payment-email] sync failed:', String(e).slice(0, 160)));
          }
        });
        // Skipped by the debounce: keep the emails, so the first pass after the window syncs and deletes them.
        if (ran) {
          await deleteCloudflareMessages(cf, bfmrPaid);
          for (const id of bfmrPaid) cache.delete(id);
          removed += bfmrPaid.length;
        }
      } catch (e) {
        console.error('[bfmr-payment-email] failed:', String(e).slice(0, 160));
      }
    }
    // Costco eGift delivery emails: save the link, then queue the card scrape (counts only in the log).
    await ingestEgiftEmails(emails);
    // Uber gift-card receipts: save the redeem link, then queue the sidecar card capture (counts only in the log).
    await ingestUberGiftEmails(emails);
    await ingestAmazonGiftEmails(emails);
    // CashStar Best Buy eGift mail: the receipt makes the order, the delivery stores the link and card. Owner by the plan's own routing.
    await ingestCashstarGiftEmails(emails, e => routeEmail(senderRules, e, { onlyUserId: userIds.length === 1 ? userIds[0] : null }).userId, {
      // The receipt PDF is made from the raw message, which the cached rows do not hold.
      loadRaw: e => fetchCloudflareRaw(cf, String(e.uid)),
    });
    // Gift Card Reward credits go on after the import above, so an order made in this same poll is already there.
    await applyAmazonRewardEmails(emails);
    // The label PDF is not in the cached rows: re-read the raw message for it, only when it is not saved yet.
    await applyWalmartReturnLabels(emails, {
      loadPdf: async (email, filename) => {
        const raw = await fetchCloudflareRaw(cf, String(email.uid));
        return raw ? extractLabelPdf(raw, filename) : null;
      },
    }).catch(e => console.error('[walmart-return-label] failed:', String(e).slice(0, 160)));
    // Amazon's label is behind a login: queue the extension to fetch it (off unless AMAZON_RETURN_LABEL_FETCH=1).
    try {
      await queueAmazonReturnLabelFetches(emails);
    } catch (e) {
      console.error('[amazon-return-label] failed:', String(e).slice(0, 160));
    }
    // Return started / drop-off / refund emails become OrderReturn rows; a refunded Darkbloom purchase follows into bloom-ledger.
    await applyAmazonReturnEvents(emails).catch(e => console.error('[amazon-return-event] failed:', String(e).slice(0, 160)));
    // Links saved while no recipient address was known: queue them once one is set.
    await sweepEgiftScrapes().catch(() => undefined);
    await alertActionNeeded(plan.actionNeeded).catch(e => console.error('[email-action-needed] alert failed:', String(e).slice(0, 160)));
    await answerCardIssues(plan.actionNeeded);
    await alertHeld(plan.held);
    const sidecarUser = trackingUserId();
    const cancelledNow = new Set(filledCancels.filter(c => c.userId === sidecarUser).map(c => c.order));
    if (imported[sidecarUser] || cancelledNow.size) await fillGaps(plan.users.get(sidecarUser), sidecarUser, cancelledNow).catch(e => console.error('[gap-fill] failed:', String(e).slice(0, 160)));
    await queueEmailVisits(sidecarUser, plan.amazonVisits.filter(v => v.userId === sidecarUser)).catch(e => console.error('[amazon-visits] queue failed:', String(e).slice(0, 160)));
    await backfillEgiftLinks(cf).catch(e => console.error('[egift-backfill] failed:', String(e).slice(0, 160)));
    await backfillCancelled(cf).catch(e => console.error('[cancelled-backfill] failed:', String(e).slice(0, 160)));
    await nudgeMissingTracking(plan.shippedNoTracking, new Set(Object.keys(imported).map(Number))).catch(e => console.error('[email-auto-import] tracking nudge failed:', String(e).slice(0, 160)));
    await triageUnknown(cf);
    return { pulled: emails.length, imported, held: plan.held.length, removed };
  } catch (e) {
    console.error('[email-auto-import] run failed:', String(e).slice(0, 200));
    return null;
  } finally {
    running = false;
  }
}

export function startEmailAutoImport(): void {
  // Background pull only: the Email tab's own import (app/api/email/*) is a person's click and is never gated.
  const run = gated('email-auto-import', runEmailAutoImport);
  setTimeout(() => { void run(); }, BOOT_DELAY_MS);
  setInterval(() => { void run(); }, POLL_MS);
  // shortcut: a ping during a run waits for the next poll, add a re-run if 5 minutes is ever too long.
  onEmailPing(() => { forgetListings(); void run(); });
}
