// Server glue for the bank feed: connect, daily sync, file import, matching, and links (BankMatch).
// Accept / ignore / personal / reset write links; with accounting.bankPosting on, the books are reconciled right after.
import { prisma, getSetting, upsertSetting } from '../../db';
import { encryptRequired, decryptRequired, hasEncryptionKey, EncryptionKeyMissingError } from '../../secrets';
import { formatOrderDateIso, isDateOnlyOrderDate } from '../../formatOrderDate.ts';
import { exclusive } from '../exclusive.ts';
import { booksEnabled, getGoLive, reconcileInner } from '../service.ts';
import { bankPostingEnabled } from './posting.ts';
import { PrismaStore } from '../prismaStore.ts';
import { postEntry } from '../ledger.ts';
import { addDays, laDay, DAY_RE } from '../dates.ts';
import { cents } from '../money.ts';
import { cbTriple, isGiftCardOrder } from '../orderPostings.ts';
import { isMapped, accountRef, parseCashbackNote, cashbackNote } from '../bankPostings.ts';
import { labeller } from './accountLabel.ts';
import { ERROR_HISTORY_KEY, parseHistory, updateHistory, unaccountedSince, syncLogLine, HISTORY_DAYS } from './feedErrorHistory.ts';
import { bridgeOrigin, carryFirstSeen, feedErrorHelp } from './feedErrorHelp.ts';
import { COST_CATEGORIES } from '../chart.ts';
import { commissionLinkRefusal, COMMISSION_KIND } from '../commission.ts';
import { interestAutoPicks, interestAccountIds, interestBusiness, INTEREST_TEXT } from './interest.ts';
import { utilityAutoPicks, UTILITY_PAYEE_KEY } from './utility.ts';
import { MOVE_ACTIONS, isMove, moveRefusal, type MoveAction } from './moves.ts';
import { planInterest, effectiveInterest, INTEREST_COST_CATEGORY } from './interest.ts';
import { loadInterestAccounts } from './interestLoad.ts';
import { darkbloomAutoPick, personalOrderAutoPick } from '../../darkbloomPurchase.ts';
import { buildBankEntry, cleanCostInput, formRefusal, type CostInput } from './darkbloomCost.ts';
import { envDeps, type Deps as LedgerDeps } from '../../darkbloomPurchaseService.ts';
import { findCandidates, postEntry as postBloomEntry, releaseEntry, storeReceipt, uploadBankReceipt } from './darkbloomCostLedger.ts';
import { claimSetupToken, fetchAccounts, SimpleFinError, dateWindows, type ClientOpts } from './simplefin.ts';
import { pruneRequestLog, budgetAllows, syncRange, MIN_MANUAL_SYNC_GAP_MS, scheduleSlot, scheduledSyncDue, historyGap, historyStart } from './window.ts';
import { planIngest, postedCopies, pairCrossSource } from './dedupe.ts';
import { transferRefusal } from './transferPair.ts';
import { cardPaymentRefusal, cardPaymentAuto, cardAccountIdOf, lastFoursIn } from './cardPayments.ts';
import { loadCardPaymentPicks, loadCardSideFlags, loadDebitLinks, type DebitLink } from './cardPaymentsLoad.ts';
import { amazonPaymentPicks } from './amazonCharges.ts';
import { personPaymentPicks, namedSwap, nearNumberPick, rewardsAutoPick, transferAutoPicks, cardPaymentPicks, cardStepOpen, cardStepRivals, precedentPlan, saysPayment, type PastTransfer } from './autofix.ts';
import { groupMerchants } from './merchants.ts';
import { loadCancelledCharges, returnOrderIds } from './cancelRefundLoad.ts';
import { cancelRefundKind } from './cancelRefund.ts';
import { parseOfx, looksLikeOfx, MAX_OFX_BYTES } from './ofx.ts';
import { budgetAccess } from '../../budget/access.ts';
import { budgetAfterSync } from '../../budget/afterSync.ts';
import { sendBudgetAlert } from '../../budget/alertsRun.ts';
import type { AlertMessage } from '../../budget/types.ts';
import {
  suggestAll, costcoReceiptNumber, bonusCap, cancelRefundAutoPicks, refundAutoPicks, closedSpreadPairs, uniqueTransferPairs, dayDiff, REWARD_SETTLE_DAYS, TRANSFER_DAYS, WAREHOUSE_CHARGE_MAX_DAYS, closedTwinPairs, orderNumberAutoPicks, expectedChargeCents, costIsChargeTotal, notesShowPayPal, orderCovered, matchRules, suggestPortalCashback, allocateDeposit, depositAutoOption, certainDepositOption, isBuyingGroupName,
  type MatchPayout, type MatchGroupPayment, type DepositPart, type DepositOption, type MatchTxn, type MatchAccount, type MatchOrder, type MatchReturn, type MatchRecv, type CardLastFours, type CashbackOption, type MatchReceipt, type StrayReceipt, type Suggestion,
} from '../match.ts';
import { closedOnRefusal, isPostClose, leftoverCents, leftoverMessage } from './closed.ts';
import { checkSplit, mergeLinks, type SplitPart } from './split.ts';
import { loadPayoutOrders, loadGroupPayments } from './payoutOrders.ts';
import { learnAlias, loadAliases, listAliases, setAlias, loadDepositShortfall } from './payouts.ts';
import { shortNote } from '../payoutReview.ts';
import type { BankAcctIn, BankTxnIn, FeedError } from './types.ts';
import { loadTies, orderCardOkForAccount } from '../cardTiesLoad.ts';
import { withTies } from '../cardTies.ts';
import { receiptGifts } from '../../costcoReceiptPage.ts';
import { normalizeReceiptNumber } from '../../costcoReceiptMatch.ts';
import type { ReceiptData } from '../../costcoReceipt.ts';

const REQ_LOG_KEY = 'bank.simplefin.requests';

async function readLog(userId: number): Promise<number[]> {
  try { const v = JSON.parse((await getSetting(userId, REQ_LOG_KEY))?.value ?? '[]'); return Array.isArray(v) ? v.filter((x: unknown) => typeof x === 'number') : []; } catch { return []; }
}

export { EncryptionKeyMissingError, hasEncryptionKey };

// ---- ingest ----

type Source = 'simplefin' | 'ofx' | 'csv';

async function ingestAccount(userId: number, connectionId: number | null, provider: string, source: Source, a: BankAcctIn, window: { windowStart: string; windowEnd: string } | null, forceAccountId?: number) {
  let acct = forceAccountId != null
    ? await prisma.bankAccount.findFirst({ where: { id: forceAccountId, userId } })
    : await prisma.bankAccount.findFirst({ where: { userId, provider, providerAccountId: a.providerAccountId } });
  if (forceAccountId != null && !acct) throw new Error('unknown account');
  if (!acct) {
    acct = await prisma.bankAccount.create({
      data: {
        userId, connectionId, provider, providerAccountId: a.providerAccountId, name: a.name, orgName: a.orgName, currency: a.currency,
        kind: a.kind, last4: a.last4, balanceCents: a.balanceCents, balanceDate: a.balanceDate,
      },
    });
  } else {
    // Never overwrite what the user set (links, last4 they corrected); refresh what the bank owns.
    await prisma.bankAccount.update({
      where: { id: acct.id },
      data: {
        ...(connectionId != null ? { connectionId } : {}),
        ...(source === 'simplefin' ? { name: a.name, orgName: a.orgName, currency: a.currency } : {}),
        ...(acct.last4 == null && a.last4 ? { last4: a.last4 } : {}),
        ...(a.balanceCents != null && (a.balanceDate ?? '') >= (acct.balanceDate ?? '') ? { balanceCents: a.balanceCents, balanceDate: a.balanceDate } : {}),
      },
    });
  }
  if (a.balanceCents != null && source !== 'csv') {
    const date = a.balanceDate ?? laDay(new Date());
    await prisma.statementBalance.upsert({
      where: { bankAccountId_date_source: { bankAccountId: acct.id, date, source } },
      create: { bankAccountId: acct.id, date, balanceCents: a.balanceCents, source },
      update: { balanceCents: a.balanceCents },
    });
  }
  const existing = await prisma.bankTransaction.findMany({
    where: { bankAccountId: acct.id },
    select: { id: true, providerTxnId: true, postedDate: true, pending: true, matchStatus: true, amountCents: true, description: true, transactedDate: true, noRule: true, source: true },
  });
  // The same transaction can arrive from both SimpleFIN and a file import under different ids. Pair such rows (see
  // pairCrossSource) and store the newcomer as an ignored 'duplicate of' its twin, so nothing is lost and it can be undone.
  const dupLinks = await prisma.bankMatch.findMany({ where: { userId, kind: 'ignore', matchedBy: 'dedupe', txn: { bankAccountId: acct.id } }, select: { txnId: true, note: true } });
  const taken = new Set<number>(dupLinks.map(l => l.txnId));
  for (const l of dupLinks) { const m = /duplicate of #(\d+)/.exec(l.note ?? ''); if (m) taken.add(Number(m[1])); }
  const { rows: incoming, pairs } = pairCrossSource(existing, a.transactions, source, taken);
  const plan = planIngest(existing, incoming, window);
  const data = (r: BankTxnIn) => ({
    postedDate: r.postedDate, transactedDate: r.transactedDate, amountCents: r.amountCents, description: r.description,
    payee: r.payee, memo: r.memo, pending: r.pending,
  });
  const statusOf = new Map(existing.map(e => [e.id, e]));
  // A posted row stored earlier that has links of its own keeps them: the pending row stays (it is not deleted) and we log it.
  let moves = plan.moves, deleteIds = plan.deleteIds;
  if (moves.length) {
    const owned = new Set((await prisma.bankMatch.findMany({ where: { userId, txnId: { in: moves.map(m => m.toId) } }, select: { txnId: true } })).map(l => l.txnId));
    const refused = moves.filter(m => owned.has(m.toId));
    if (refused.length) {
      console.warn(`bank ingest: kept ${refused.length} pending row(s) with links, their posted rows already have links`);
      const keep = new Set(refused.map(m => m.fromId));
      moves = moves.filter(m => !keep.has(m.fromId));
      deleteIds = deleteIds.filter(id => !keep.has(id));
    }
  }
  for (const u of plan.update) if (u.rekey) console.log(`[bank/ingest] pending ${u.id} -> ${u.id} (tier ${u.tier})`);
  for (const m of moves) console.log(`[bank/ingest] pending ${m.fromId} -> ${m.toId} (tier ${m.tier})`);
  if (plan.amountChanged.length) console.warn(`bank ingest: ${plan.amountChanged.length} linked row(s) changed amount when they posted, flagged in the Bank tab`);
  // One transaction: insert, update (rekey included), move links, delete the stale rows.
  const ops = [
    ...plan.insert.map(r => prisma.bankTransaction.create({ data: { userId, bankAccountId: acct!.id, providerTxnId: r.providerTxnId, source, ...data(r) } })),
    // Updates keep matchStatus and the links, so a pending row that posts stays matched. A rekey also takes the posted row's new id.
    ...plan.update.map(u => prisma.bankTransaction.update({ where: { id: u.id }, data: { ...data(u.row), ...(u.rekey ? { providerTxnId: u.row.providerTxnId } : {}) } })),
    // A pending row re-issued as a posted row stored earlier: its links (and its transfer partner's link back) and its
    // status and rule opt-out move there first, since deleting the pending row deletes its links.
    ...moves.flatMap(m => [
      prisma.bankMatch.updateMany({ where: { userId, txnId: m.fromId }, data: { txnId: m.toId } }),
      prisma.bankMatch.updateMany({ where: { userId, refId: m.fromId, kind: { in: ['transfer', 'reversal_pair'] } }, data: { refId: m.toId } }),
      prisma.bankTransaction.update({ where: { id: m.toId }, data: { matchStatus: statusOf.get(m.fromId)?.matchStatus ?? 'matched', suggestion: null, noRule: statusOf.get(m.fromId)?.noRule ?? false } }),
    ]),
    ...(deleteIds.length ? [prisma.bankTransaction.deleteMany({ where: { id: { in: deleteIds } } })] : []),
  ];
  if (ops.length) await prisma.$transaction(ops);
  for (const p of pairs) {
    await prisma.$transaction(async tx => {
      const t = await tx.bankTransaction.create({ data: { userId, bankAccountId: acct!.id, providerTxnId: p.row.providerTxnId, source, ...data(p.row), matchStatus: 'ignored' } });
      await tx.bankMatch.create({ data: { userId, txnId: t.id, kind: 'ignore', refId: 0, amountCents: Math.abs(p.row.amountCents), note: `duplicate of #${p.twinId}`, matchedBy: 'dedupe' } });
    });
  }
  if (pairs.length) console.log(`[bank/ingest] ${pairs.length} row(s) stored as duplicates of rows from another source`);
  return { accountId: acct.id, inserted: plan.insert.length + pairs.length, updated: plan.update.length, removed: deleteIds.length - moves.length, moved: moves.length, amountChanged: plan.amountChanged.length };
}

// ---- connect / sync ----

export async function connectSimpleFin(userId: number, setupToken: string, opts: ClientOpts = {}) {
  // Check the key BEFORE claiming: a Setup Token can only be claimed once, so a failure after the claim would lose it.
  if (!hasEncryptionKey()) throw new EncryptionKeyMissingError();
  const accessUrl = await claimSetupToken(setupToken, opts);
  const enc = encryptRequired(accessUrl);
  const existing = await prisma.bankConnection.findFirst({ where: { userId, provider: 'simplefin' } });
  const conn = existing
    ? await prisma.bankConnection.update({ where: { id: existing.id }, data: { accessUrlEnc: enc, lastError: null, lastErrors: null } })
    : await prisma.bankConnection.create({ data: { userId, provider: 'simplefin', accessUrlEnc: enc } });
  return conn.id;
}

export async function disconnect(userId: number) {
  await prisma.bankConnection.deleteMany({ where: { userId, provider: 'simplefin' } }); // accounts and rows stay (connectionId -> null)
}

function parseErrors(raw: string | null): FeedError[] {
  try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v.filter((e): e is FeedError => !!e && typeof e === 'object' && typeof (e as FeedError).code === 'string') : []; } catch { return []; }
}

export type SyncSummary = { inserted: number; updated: number; removed: number; moved: number; accounts: number; errors: FeedError[]; requests: number };

export async function syncSimpleFin(userId: number, opts: ClientOpts & { now?: Date; manual?: boolean } = {}): Promise<SyncSummary> {
  const out: { alert: AlertMessage | null } = { alert: null }; // an object, not a let: TS narrows a closure-assigned let to null
  const sum = await exclusive(userId, async () => {
    const now = opts.now ?? new Date();
    const conn = await prisma.bankConnection.findFirst({ where: { userId, provider: 'simplefin' } });
    if (!conn) throw new Error('no SimpleFIN connection');
    if (opts.manual && conn.lastSyncAt && now.getTime() - conn.lastSyncAt.getTime() < MIN_MANUAL_SYNC_GAP_MS) {
      throw new Error('synced a moment ago; SimpleFIN allows about 24 requests a day, try again in a few minutes');
    }
    const range = syncRange(conn.lastSyncAt, now);
    const nWindows = dateWindows(range.startDay, range.endDay).length;
    const log = pruneRequestLog(await readLog(userId), now.getTime());
    if (!budgetAllows(log, now.getTime(), nWindows)) throw new Error('SimpleFIN daily request budget (24) used up; try again later');
    let result, accessUrl: string;
    try {
      accessUrl = decryptRequired(conn.accessUrlEnc);
      result = await fetchAccounts(accessUrl, range, opts);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'sync failed';
      await prisma.bankConnection.update({ where: { id: conn.id }, data: { lastError: msg.slice(0, 500) } });
      if (e instanceof SimpleFinError || e instanceof EncryptionKeyMissingError) throw e;
      throw new Error(msg);
    }
    await upsertSetting(userId, REQ_LOG_KEY, JSON.stringify([...log, ...Array(result.requests).fill(now.getTime())]));
    const sum: SyncSummary = { inserted: 0, updated: 0, removed: 0, moved: 0, accounts: result.accounts.length, errors: result.errors, requests: result.requests };
    for (const a of result.accounts) {
      // shortcut: pending rows older than the 30-day window are never re-checked, so one the bank drops after 31+ days stays stored, upgrade if that shows up.
      // An account the same response names in an error may have an incomplete list: no window, so its pending rows are not cleared.
      const r = await ingestAccount(userId, conn.id, 'simplefin', 'simplefin', a, errorNames(result.errors, a) ? null : { windowStart: range.startDay, windowEnd: range.endDay });
      sum.inserted += r.inserted; sum.updated += r.updated; sum.removed += r.removed; sum.moved += r.moved;
    }
    const back = await backfillHistory(userId, conn.id, accessUrl!, result.accounts.map(a => a.providerAccountId), range.startDay, [...log, ...Array(result.requests).fill(now.getTime())], now, opts);
    sum.inserted += back.inserted; sum.requests += back.requests;
    const stamped = carryFirstSeen(parseErrors(conn.lastErrors), result.errors, now);
    await prisma.bankConnection.update({
      where: { id: conn.id },
      data: { lastSyncAt: now, lastError: null, lastErrors: stamped.length ? JSON.stringify(stamped) : null },
    });
    try { // the record of past problems is only for display: failing to save it must not stop matching
      await upsertSetting(userId, ERROR_HISTORY_KEY, JSON.stringify(updateHistory(parseHistory((await getSetting(userId, ERROR_HISTORY_KEY))?.value), stamped, now)));
    } catch { console.warn('[bank/sync] could not save the problem history'); }
    console.log(syncLogLine(result.accounts.length, stamped));
    // A budget-only user has no books: matching could write personal/cost links and cost entries.
    if (await booksEnabled(userId)) { await runMatchingInner(userId); await postAfterChange(userId); }
    out.alert = await budgetAfterSync(userId, now); // inside the lock, no network
    return sum;
  });
  if (out.alert) await sendBudgetAlert(userId, out.alert, opts.now ?? new Date()); // outside the lock, never throws
  return sum;
}

// v2: fetch every account's history once more, for the rows the old 5-day overlap missed (added late by the bank).
const HISTORY_KEY = 'bank.simplefin.history.v2';

/**
 * Every account's history reaches back to historyStart (2026-01-01). A sync fetches only the last month, so an account the
 * bridge starts sending after the first sync, or one stored before this existed, would never get its older rows (card
 * payments from checking then have no other side and stay open). Once per account, fetch [historyStart, this sync's
 * window) for the ones that lack it; the setting records the first day fetched per account. When the budget is short or
 * the request fails it is tried again next sync; it never fails the sync. The first sync's own window counts.
 */
async function backfillHistory(
  userId: number, connId: number, accessUrl: string, seen: string[], syncStart: string, log: number[], now: Date, opts: ClientOpts,
): Promise<{ inserted: number; requests: number }> {
  const none = { inserted: 0, requests: 0 };
  // Stored as { done: id -> first day fetched, tries: id -> history attempts so far }.
  let covered: Record<string, string> = {};
  let tries: Record<string, number> = {};
  try {
    const v = JSON.parse((await getSetting(userId, HISTORY_KEY))?.value ?? '{}');
    if (v?.done && typeof v.done === 'object' && !Array.isArray(v.done)) covered = Object.fromEntries(Object.entries(v.done).filter(([, d]) => typeof d === 'string' && DAY_RE.test(d as string))) as Record<string, string>;
    if (v?.tries && typeof v.tries === 'object' && !Array.isArray(v.tries)) tries = Object.fromEntries(Object.entries(v.tries).filter(([, n]) => Number.isInteger(n) && (n as number) > 0)) as Record<string, number>;
  } catch { /* unreadable: fetch again */ }
  const save = (ids: string[], day: string) => upsertSetting(userId, HISTORY_KEY, JSON.stringify({ done: { ...covered, ...Object.fromEntries(ids.map(id => [id, day])) }, tries }));
  // This sync's own window already reaches back far enough (the first sync): record it.
  const reached = seen.filter(id => !covered[id] || covered[id] > syncStart);
  if (reached.length) { await save(reached, syncStart); for (const id of reached) covered[id] = syncStart; }
  const gap = historyGap(covered, seen, historyStart(now), syncStart);
  if (!gap) return none;
  const n = dateWindows(gap.startDay, gap.endDay).length;
  if (!budgetAllows(log, now.getTime(), n)) {
    console.warn(`[bank/sync] history for ${gap.accountIds.length} account(s) waits for request budget`);
    return none;
  }
  let res;
  try {
    res = await fetchAccounts(accessUrl, gap, opts);
  } catch (e) {
    await upsertSetting(userId, REQ_LOG_KEY, JSON.stringify([...log, ...Array(n).fill(now.getTime())]));
    console.warn(`[bank/sync] history for ${gap.accountIds.length} account(s) failed, trying again next sync: ${e instanceof SimpleFinError ? e.message : 'error'}`);
    return { inserted: 0, requests: n };
  }
  await upsertSetting(userId, REQ_LOG_KEY, JSON.stringify([...log, ...Array(res.requests).fill(now.getTime())]));
  let inserted = 0;
  for (const a of res.accounts) {
    if (!gap.accountIds.includes(a.providerAccountId)) continue; // a bridge that ignores the filter sends every account
    // No window: the history fetch only adds and refreshes rows. Clearing vanished pending rows stays with the live
    // sync, whose window reaches today (this one ends where that one starts, so it would wrongly clear its edge).
    inserted += (await ingestAccount(userId, connId, 'simplefin', 'simplefin', a, null)).inserted;
  }
  // Done for an account that came back with rows and no error naming it, its connection or the whole bridge (no ids).
  // One left out, empty or with an error tries again next sync, at most 3 completed pulls in all (a dormant account stays
  // empty). A pull that throws is not counted: it is retried next sync, as before.
  const withRows = new Set(res.accounts.filter(a => a.transactions.length > 0 && !errorNames(res.errors, a)).map(a => a.providerAccountId));
  const wide = res.errors.some(e => e.accountId == null && e.connId == null);
  const open = gap.accountIds.filter(id => !withRows.has(id) || wide);
  for (const id of open) tries[id] = (tries[id] ?? 0) + 1;
  const gaveUp = open.filter(id => tries[id] >= 3);
  const retry = open.filter(id => tries[id] < 3);
  await save(gap.accountIds.filter(id => !retry.includes(id)), gap.startDay);
  console.log(`[bank/sync] history from ${gap.startDay} for ${gap.accountIds.length} account(s): ${inserted} row(s)${retry.length ? `, ${retry.length} to retry` : ''}${gaveUp.length ? `, gave up on ${gaveUp.length} after 3 attempts` : ''}`);
  return { inserted, requests: res.requests };
}

/** An error in the same response names this account, or its connection without naming an account: its list may be incomplete. */
function errorNames(errors: FeedError[], a: BankAcctIn): boolean {
  return errors.some(e => e.accountId === a.providerAccountId || (e.accountId == null && e.connId != null && e.connId === a.connId));
}

/**
 * The scheduled sync, run from a 10-minute tick: once per 6-hour LA slot (00:00, 06:00, 12:00, 18:00) per user.
 * Whether a slot is done comes from the stored lastSyncAt, so a restart never starts an extra sync, and a manual sync
 * inside the slot counts. A failed sync is not retried until the next slot (the bridge's quota is about 24 a day).
 */
const triedSlot = new Map<number, string>();
export async function syncAllBankUsers(now = new Date(), opts: ClientOpts = {}): Promise<void> {
  const rows = await prisma.bankConnection.findMany({ where: { provider: 'simplefin' }, select: { userId: true, lastSyncAt: true } });
  const slot = scheduleSlot(now);
  for (const r of rows) {
    try {
      if (!scheduledSyncDue(r.lastSyncAt, now) || triedSlot.get(r.userId) === slot) continue;
      if (!(await booksEnabled(r.userId)) && !(await budgetAccess(r.userId))) continue;
      triedSlot.set(r.userId, slot);
      await syncSimpleFin(r.userId, { ...opts, now });
    } catch (e) { console.error('[books] bank sync failed for user', r.userId, e instanceof Error ? e.message : 'error'); }
  }
}

// ---- OFX / QFX upload ----

export async function importOfx(userId: number, bytes: Uint8Array, bankAccountId?: number) {
  if (bytes.length > MAX_OFX_BYTES) throw new Error(`file is larger than ${MAX_OFX_BYTES / 1024 / 1024} MB`);
  const text = Buffer.from(bytes).toString('utf8');
  if (!looksLikeOfx(text)) throw new Error('that does not look like an OFX or QFX file');
  const stmts = parseOfx(text);
  if (bankAccountId != null && stmts.length > 1) throw new Error('this file holds several accounts; import it without choosing one');
  return exclusive(userId, async () => {
    let inserted = 0, updated = 0;
    for (const s of stmts) {
      const a: BankAcctIn = {
        providerAccountId: s.providerAccountId, name: `${s.org ?? 'Imported'} ${s.kind === 'credit' ? 'card' : 'account'}${s.last4 ? ` ${s.last4}` : ''}`,
        orgName: s.org, currency: s.currency, kind: s.kind, last4: s.last4, balanceCents: s.balanceCents, balanceDate: s.balanceDate, transactions: s.transactions,
      };
      // Files are partial views: never delete anything (window null), and re-uploading changes nothing.
      const r = await ingestAccount(userId, null, 'ofx', 'ofx', a, null, bankAccountId);
      inserted += r.inserted; updated += r.updated;
    }
    await runMatchingInner(userId);
    await postAfterChange(userId);
    await budgetAfterSync(userId, new Date(), { alerts: false });
    return { accounts: stmts.length, inserted, updated };
  });
}

// ---- matching ----

async function runMatchingInner(userId: number) {
  const [allTxnRows, accts, orderRows, dbOrderRows, dbChargeSums, blockedRows, personalSums, cards, chargeSums, refundSums, returnRows, cbOrders, cbLinks, rules, mappedAccts] = await Promise.all([
    prisma.bankTransaction.findMany({ where: { userId, matchStatus: { in: ['unmatched', 'suggested'] }, account: { hidden: false } } }),
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, last4: true, creditCardId: true, ledgerAccountId: true, closedOn: true } }),
    prisma.order.findMany({ where: { userId, cardId: { not: null }, darkbloomCategory: null, blockedAddressPattern: null } }), // cancelled ones too: they block a twin auto-accept
    prisma.order.findMany({ where: { userId, cancelled: false, cardId: { not: null }, darkbloomCategory: { not: null } } }),
    prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'darkbloom_cost', refId: { gt: 0 } }, _sum: { amountCents: true } }),
    prisma.order.findMany({ where: { userId, cancelled: false, cardId: { not: null }, darkbloomCategory: null, blockedAddressPattern: { not: null } } }),
    prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'personal', refId: { gt: 0 } }, _sum: { amountCents: true } }),
    prisma.creditCard.findMany({ where: { userId }, include: { lastFours: true } }),
    prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_charge' }, _sum: { amountCents: true } }),
    prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_refund' }, _sum: { amountCents: true } }),
    prisma.orderReturn.findMany({ where: { status: 'refunded', order: { userId, cardId: { not: null } } }, include: { order: { select: { cardId: true } } } }),
    prisma.order.findMany({ where: { userId, cancelled: false, OR: [{ cashbackAmount: { gt: 0 } }, { portalCashback: { gt: 0 } }, { amexOfferDollars: { gt: 0 } }] }, include: { card: { include: { rateHistory: true } } } }),
    prisma.bankMatch.findMany({ where: { userId, kind: 'cashback' } }),
    prisma.matchRule.findMany({ where: { userId, enabled: true }, orderBy: { id: 'asc' } }),
    prisma.bankAccount.findMany({ where: { userId, OR: [{ creditCardId: { not: null } }, { ledgerAccountId: { not: null } }] }, select: { id: true, creditCardId: true, ledgerAccountId: true, personal: true } }),
  ]);
  // Rows dated after a closed account's closedOn are kept for review but never auto-matched.
  const closedOnById = new Map(accts.map(a => [a.id, a.closedOn]));
  // A posted row whose matched pending copy the bank still sends is left alone (dedupe.ts postedCopies).
  const linkedPending = await prisma.bankTransaction.findMany({ where: { userId, pending: true, matchStatus: { in: ['matched', 'ignored'] } }, select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, description: true } });
  const asCopy = (t: { id: number; bankAccountId: number; postedDate: string; amountCents: number; description: string }) => ({ id: t.id, accountId: t.bankAccountId, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description });
  const copies = postedCopies(allTxnRows.filter(t => !t.pending).map(asCopy), linkedPending.map(asCopy));
  // Pending rows wait until they post: the amount and text can still change, and the posted row replaces them.
  const txnRows = allTxnRows.filter(t => !t.pending && !isPostClose(closedOnById.get(t.bankAccountId), t.postedDate) && !copies.has(t.id));
  const charged = new Map(chargeSums.map(g => [g.refId, g._sum.amountCents ?? 0]));
  const refunded = new Map(refundSums.map(g => [g.refId, g._sum.amountCents ?? 0]));
  const txns: MatchTxn[] = txnRows.map(t => ({ id: t.id, accountId: t.bankAccountId, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, matchStatus: t.matchStatus }));
  // Ship day per order: the earliest shippedAt among its tracking numbers (one query for all of them).
  const trackingOf = (notes: string | null) => String(notes ?? '').split(',').map(x => x.trim()).filter(Boolean);
  const wanted = [...new Set(orderRows.flatMap(o => trackingOf(o.trackingNumbers)))];
  const shipRows = wanted.length ? await prisma.carrierDelivery.findMany({ where: { userId, trackingNumber: { in: wanted }, shippedAt: { not: null } }, select: { trackingNumber: true, shippedAt: true } }) : [];
  const shippedAt = new Map(shipRows.map(r => [r.trackingNumber, r.shippedAt!]));
  const shipDayOf = (o: { trackingNumbers: string | null }): string | null => {
    const ds = trackingOf(o.trackingNumbers).map(n => shippedAt.get(n)).filter((d): d is Date => d != null).sort((a, b) => a.getTime() - b.getTime());
    return ds.length ? laDay(ds[0]) : null;
  };
  const orders: MatchOrder[] = orderRows.map(o => ({
    id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: formatOrderDateIso(o.orderDate), cardId: o.cardId,
    cost: o.cost, shippingCost: o.shippingCost, insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: o.cancelled,
    costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl),
    linkedCents: charged.get(o.id) ?? 0, paypal: notesShowPayPal(o.notes), shipDay: shipDayOf(o),
    // Resell orders only: Darkbloom purchases keep their UTC days.
    day: isDateOnlyOrderDate(o.orderDate) ? formatOrderDateIso(o.orderDate) : laDay(o.orderDate),
  }));
  const dbCharged = new Map(dbChargeSums.map(g => [g.refId, g._sum.amountCents ?? 0]));
  const darkbloomOrders: MatchOrder[] = dbOrderRows.map(o => ({
    id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: formatOrderDateIso(o.orderDate), cardId: o.cardId,
    cost: o.cost, shippingCost: o.shippingCost, insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: o.cancelled,
    costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl),
    linkedCents: dbCharged.get(o.id) ?? 0,
    day: isDateOnlyOrderDate(o.orderDate) ? formatOrderDateIso(o.orderDate) : laDay(o.orderDate),
  }));
  const personalLinked = new Map(personalSums.map(g => [g.refId, g._sum.amountCents ?? 0]));
  const blockedOrders: MatchOrder[] = blockedRows.map(o => ({
    id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: formatOrderDateIso(o.orderDate), cardId: o.cardId,
    cost: o.cost, shippingCost: o.shippingCost, insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: o.cancelled,
    costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl),
    linkedCents: personalLinked.get(o.id) ?? 0,
    day: isDateOnlyOrderDate(o.orderDate) ? formatOrderDateIso(o.orderDate) : laDay(o.orderDate),
  }));
  const plainLastFours: CardLastFours = new Map(cards.map(c => [c.id, new Set([...(c.last4 ? [c.last4] : []), ...c.lastFours.map(l => l.last4)])]));
  // Cards with no account of their own that the owner's confirmed links show are paid by one account (lib/books/cardTies.ts).
  const ties = await loadTies(userId);
  const lastFours = withTies(plainLastFours, ties);
  const taken = new Set(orders.filter(orderCovered).map(o => o.id));
  // Receipt photos' TOTALs on open resell orders (photo OCR, lib/receiptParse.ts): a charge of a whole receipt is split.
  const openOrders = orders.filter(o => !o.cancelled && !taken.has(o.id));
  const receipts = await loadReceiptTotals(userId, new Set(openOrders.map(o => o.id)));
  const warehouse = await loadWarehouseReceipts(userId, openOrders);
  const events = await new PrismaStore().eventDates([...new Set(returnRows.map(r => r.orderId))]);
  const cancelRefunded = new Map((await prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: { in: CANCEL_REFUND_KINDS }, refId: { in: [...new Set(returnRows.map(r => r.orderId))] } }, _sum: { amountCents: true } })).map(g => [g.refId, g._sum.amountCents ?? 0]));
  const returns: MatchReturn[] = returnRows.map(r => ({
    id: r.id, orderId: r.orderId, cardId: r.order.cardId, refundCents: cents(r.refundAmount ?? 0),
    refundedDate: events.get(r.orderId)?.get(`refunded:${r.id}`) ?? (r.refundedAt ? laDay(r.refundedAt) : null),
    linkedCents: (refunded.get(r.id) ?? 0) + (cancelRefunded.get(r.orderId) ?? 0), // a cancelled order's own refund links use up its return too
  }));
  const takenReturnIds = new Set(returns.filter(r => (r.linkedCents ?? 0) >= r.refundCents).map(r => r.id));
  // Open cashback receivables per order: what the order carries less what bank links already cleared.
  const cleared = new Map<number, { cb: number; ax: number; portal: number }>();
  for (const l of cbLinks) {
    const p = parseCashbackNote(l.note, l.amountCents), c = cleared.get(l.refId) ?? { cb: 0, ax: 0, portal: 0 };
    cleared.set(l.refId, { cb: c.cb + p.cb, ax: c.ax + p.ax, portal: c.portal + p.portal });
  }
  const chargesOf = new Map<number, { accountId: number; day: string; amountCents: number }[]>();
  for (const l of await prisma.bankMatch.findMany({ where: { userId, kind: 'order_charge' }, select: { refId: true, amountCents: true, txn: { select: { bankAccountId: true, postedDate: true } } } })) {
    chargesOf.set(l.refId, [...(chargesOf.get(l.refId) ?? []), { accountId: l.txn.bankAccountId, day: l.txn.postedDate, amountCents: l.amountCents }]);
  }
  const recvs: MatchRecv[] = cbOrders.map(o => {
    const c = cleared.get(o.id) ?? { cb: 0, ax: 0, portal: 0 }, has = cbTriple(o), paid = chargesOf.get(o.id) ?? [];
    // Not every shipment may be charged yet: share the cashback out over the order's cost, not over the charges so far.
    const whole = Math.max(Math.round(o.cost * 100), paid.reduce((x, p) => x + p.amountCents, 0));
    return {
      orderId: o.id, cardId: o.cardId, orderDate: formatOrderDateIso(o.orderDate),
      cbCents: Math.max(0, has.cb - c.cb), axCents: Math.max(0, has.ax - c.ax), pcCents: Math.max(0, has.pc - c.portal),
      charges: paid.map(p => ({ accountId: p.accountId, day: p.day, cents: whole > 0 ? Math.round(has.cb * p.amountCents / whole) : 0 })),
    };
  });
  // Deposits: credits on a mapped non-card account, only once the books are on.
  const depositAccountIds = new Set(accts.filter(a => a.ledgerAccountId != null && a.creditCardId == null).map(a => a.id));
  let payouts: MatchPayout[] | undefined, aliases: Map<string, number> | undefined, groupPayments: MatchGroupPayment[] | undefined, bonusBuyerIds: Set<number> | undefined;
  if (txns.some(t => t.amountCents > 0 && depositAccountIds.has(t.accountId)) && (await booksEnabled(userId))) {
    payouts = (await loadPayoutOrders(userId)).all.map(p => ({ orderId: p.orderId, buyerId: p.buyerId, paidDay: p.paidDay, paidCents: p.paidCents, openCents: p.openCents, payOpenCents: p.payOpenCents, groupPaid: p.groupPaid, payoutDay: p.payoutDay, buyerName: p.buyerName, trackings: p.trackings }));
    aliases = await loadAliases(userId);
    groupPayments = await loadGroupPayments(userId);
    bonusBuyerIds = new Set((await prisma.buyer.findMany({ select: { id: true, name: true } })).filter(b => isBuyingGroupName(b.name)).map(b => b.id));
  }
  const cancelled = await loadCancelledCharges(userId);
  const sug = suggestAll(txns, accts as MatchAccount[], orders, lastFours, taken, { returns, takenReturnIds, recvs, cancelled, depositAccountIds, payouts, aliases, groupPayments, bonusBuyerIds, darkbloomOrders, blockedOrders, receipts: [...receipts, ...warehouse.totals], strayReceipts: warehouse.stray });

  // Step 8, user rules, on rows nothing else claimed. A rule acts at once (rules are always auto-accepted); portal rules
  // only narrow the row to portal cashback, which is suggested. A row the user undid is never re-ruled (noRule).
  const ruled = new Set<number>();
  let costMade = false;
  const noRule = new Set(txnRows.filter(t => t.noRule).map(t => t.id));
  const mappedIds = new Set(mappedAccts.map(a => a.id));
  // The card's own credit for a debit already linked as a card payment is left to the card_side flag, never ruled (it would post twice).
  const cardSideIds = new Set<number>();
  try {
    const cardAcctIds = new Set(accts.filter(a => a.creditCardId != null).map(a => a.id));
    const cardCredits = txns.filter(t => t.amountCents > 0 && cardAcctIds.has(t.accountId) && t.matchStatus !== 'matched' && t.matchStatus !== 'ignored');
    for (const id of (await loadCardSideFlags(userId, cardCredits)).keys()) cardSideIds.add(id);
  } catch { /* no flags: rules run as before */ }
  const left = txns.filter(t => !sug.has(t.id) && !noRule.has(t.id) && !cardSideIds.has(t.id));
  const hits = matchRules(left, rules, mappedIds);
  const hitTxn = new Map(txnRows.map(t => [t.id, t]));
  for (const h of hits) {
    const t = hitTxn.get(h.txnId)!, by = `rule:${h.ruleId}`, abs = Math.abs(t.amountCents);
    try {
      if (h.action === 'cashback_portal') {
        for (const c of suggestPortalCashback([left.find(x => x.id === t.id)!], recvs)) sug.set(c.txnId, { kind: 'cashback', portal: true, options: c.options });
        continue;
      }
      if (h.action === 'personal') await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: abs }], 'matched', undefined, by);
      else if (h.action === 'ignore') await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'ignore', refId: 0, amountCents: abs }], 'ignored', undefined, by);
      else if (isMove(h.action)) await writeLinks(t.id, userId, [{ txnId: t.id, kind: h.action, refId: 0, amountCents: abs }], 'matched', undefined, by);
      else if (h.action === 'cost') {
        const rule = rules.find(r => r.id === h.ruleId)!;
        const cost = await createCostFromRow(userId, t.id, { category: rule.costCategory ?? '', business: rule.business ?? 'resell' });
        await linkCost(userId, t.id, cost.id, abs, by);
        costMade = true;
      } else if (h.action.startsWith('transfer_to:') && h.partnerId != null) {
        await writeLinks(t.id, userId, [
          { txnId: t.id, kind: 'transfer', refId: h.partnerId, amountCents: abs },
          { txnId: h.partnerId, kind: 'transfer', refId: t.id, amountCents: abs },
        ], 'matched', undefined, by);
        ruled.add(h.partnerId);
      } else continue;
      ruled.add(t.id);
      await prisma.matchRule.update({ where: { id: h.ruleId }, data: { hits: { increment: 1 } } });
    } catch (e) { console.error('[books] rule', h.ruleId, 'failed on row', t.id, e instanceof Error ? e.message : 'error'); }
  }
  const askInterestIds = new Set<number>();
  // Interest rows follow the account's interest setting (interest.ts), written exactly as a click on the row would: interest income,
  // Personal, or (a card's interest charge) a cost entry. A row a rule took, one the user undid, and `ask` accounts are left alone.
  try {
    const openRows = txns.filter(t => !ruled.has(t.id) && !noRule.has(t.id) && !cardSideIds.has(t.id));
    const interestAccts = await loadInterestAccounts(userId, [...new Set(openRows.map(t => t.accountId))]);
    for (const [id, a] of interestAccts) if (effectiveInterest(a).mode === 'ask') askInterestIds.add(id); // `ask` also switches the plain auto-link below off
    for (const p of planInterest(openRows, interestAccts)) {
      const t = hitTxn.get(p.txnId)!, abs = Math.abs(t.amountCents), by = 'auto:interest';
      try {
        if (p.action === 'personal') await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: abs }], 'matched', undefined, by);
        else if (p.action === 'interest') {
          if (moveRefusal('interest', t.amountCents, mappedIds.has(t.bankAccountId))) continue;
          await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'interest', refId: 0, amountCents: abs }], 'matched', undefined, by);
        } else {
          const cost = await createCostFromRow(userId, t.id, { category: INTEREST_COST_CATEGORY, business: 'shared' });
          await linkCost(userId, t.id, cost.id, abs, by);
          costMade = true;
        }
        sug.delete(t.id); ruled.add(t.id);
      } catch (e) { console.error('[books] interest failed on row', t.id, e instanceof Error ? e.message : 'error'); }
    }
  } catch (e) { console.error('[books] interest step failed:', e instanceof Error ? e.message : 'error'); }
  if (costMade) await reconcileInner(userId, new Date()); // a cost entry posts whether or not bank posting is on

  // Receivables a credit cleared in this run: each credit was worked out alone against the same ones, so two credits must not clear one.
  const cbClaimed = new Set<number>();
  // Auto-accept (accounting.autoMatch, default off): only an exact cashback credit that fits one order.
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const [id, sg] of [...sug]) {
      if (sg.kind !== 'cashback' || sg.options.length !== 1 || sg.options[0].aggregate || sg.options[0].partial || ruled.has(id) || noRule.has(id)) continue;
      const t = hitTxn.get(id);
      if (!t || sg.options[0].units.some(u => cbClaimed.has(u.orderId))) continue;
      try { await writeCashbackLinks(t.id, userId, sg.options[0], Math.abs(t.amountCents), 'auto:cashback'); sg.options[0].units.forEach(u => cbClaimed.add(u.orderId)); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
    }
  }
  // A rewards redemption with one exact answer links whether or not autoMatch is on, a short one once it is settled; other cashback stays gated.
  // Credits that together ask an order for more than it has open are left for the user; the rewards of two shipments of one order fit.
  // An order already cleared above or by an earlier credit here waits for the next run, which counts what is left of it.
  // A guess (a partial) asks for nothing here, so it never holds back an exact credit. One cent per charge covers rounding.
  const cbOpen = new Map(recvs.map(r => [r.orderId, r.cbCents + r.axCents + r.pcCents + (r.charges?.length ?? 0)]));
  const cbAsked = new Map<number, number>();
  for (const sg of sug.values()) if (sg.kind === 'cashback') {
    const most = new Map<number, number>();
    for (const u of sg.options.flatMap(o => (o.partial ? [] : o.units))) most.set(u.orderId, Math.max(most.get(u.orderId) ?? 0, u.cents));
    for (const [oid, c] of most) cbAsked.set(oid, (cbAsked.get(oid) ?? 0) + c);
  }
  for (const [id, sg] of [...sug]) {
    const t = hitTxn.get(id), opt = t ? rewardsAutoPick(sg, t.description, dayDiff(t.postedDate, laDay(new Date())) >= REWARD_SETTLE_DAYS) : null;
    if (!t || !opt || ruled.has(id) || noRule.has(id) || opt.units.some(u => cbClaimed.has(u.orderId) || (cbAsked.get(u.orderId) ?? 0) + (opt.partial ? u.cents : 0) > (cbOpen.get(u.orderId) ?? 0))) continue;
    try { await writeCashbackLinks(t.id, userId, opt, Math.abs(t.amountCents), 'auto:rewards'); opt.units.forEach(u => cbClaimed.add(u.orderId)); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
  }
  // A Darkbloom purchase's charge auto-links (as a Darkbloom cost) only with autoMatch on, one order, and an exact amount.
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const [id, sg] of [...sug]) {
      if (sg.kind !== 'darkbloom_cost') continue;
      const pick = darkbloomAutoPick(sg), t = hitTxn.get(id);
      if (pick == null || !t || ruled.has(id) || noRule.has(id) || !mappedIds.has(t.bankAccountId)) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'darkbloom_cost', refId: pick, amountCents: Math.abs(t.amountCents), note: 'Darkbloom purchase' }], 'matched', undefined, 'auto:darkbloom_cost'); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
    }
  }
  // A blocked order's charge auto-links as Personal (remembering the order) only with autoMatch on, one order, an exact amount,
  // and no other open row fitting the same order.
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    const claims = new Map<number, number>();
    for (const sg of sug.values()) if (sg.kind === 'personal_order') for (const o of sg.orderIds) claims.set(o, (claims.get(o) ?? 0) + 1);
    for (const [id, sg] of [...sug]) {
      if (sg.kind !== 'personal_order') continue;
      const pick = personalOrderAutoPick(sg, claims), t = hitTxn.get(id);
      if (pick == null || !t || ruled.has(id) || noRule.has(id)) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: pick, amountCents: Math.abs(t.amountCents), note: `Blocked order ${sg.numbers[0] ?? `#${pick}`}` }], 'matched', undefined, 'auto:personal_order'); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
    }
  }
  // A charge that is to the cent a receipt's TOTAL, or the one charge from a Costco receipt's warehouse, one order and one row:
  // the order's part and the rest Personal.
  const autoMatch = (await getSetting(userId, 'accounting.autoMatch'))?.value === 'true', today = new Date().toISOString().slice(0, 10);
  for (const [id, sg] of [...sug]) {
    if (sg.kind !== 'receipt_split' || !sg.certain || ruled.has(id) || noRule.has(id)) continue;
    const t = hitTxn.get(id);
    if (!t || sg.orderCents + sg.personalCents !== Math.abs(t.amountCents)) continue;
    // No total was read: only with autoMatch on, and once the trip's window is over, so a second charge has had time to post.
    if (sg.from === 'warehouse' && (!autoMatch || dayDiff(t.postedDate, today) <= WAREHOUSE_CHARGE_MAX_DAYS)) continue;
    try { await writeLinks(t.id, userId, receiptSplitLinks(t.id, sg), 'matched', undefined, sg.from === 'warehouse' ? 'auto:warehouse_trip' : 'auto:receipt_total', true); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
  }
  // A charge whose description carries its order's number (Walmart's descriptor does) links at once: one order, not late,
  // and no other open row offered that order.
  for (const [id, orderId] of orderNumberAutoPicks(sug)) {
    const t = hitTxn.get(id);
    if (!t || ruled.has(id) || noRule.has(id)) continue;
    try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: orderId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:order_number'); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
  }
  // A charge naming an order that an amount-only pick already took: swap the two (namedSwap), or link a number one or two digits
  // off (nearNumberPick). Whether or not autoMatch is on.
  const txnById = new Map(txns.map(t => [t.id, t]));
  // Orders earlier steps (this run or before) linked are not free: `orders` was loaded before them. Refresh what each holds, and
  // keep it current below, so one order never ends up with two charges.
  const heldNow = new Map((await prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_charge' }, _sum: { amountCents: true } })).map(g => [g.refId, g._sum.amountCents ?? 0]));
  for (const o of orders) o.linkedCents = heldNow.get(o.id) ?? 0;
  const addHeld = (orderId: number, cents: number) => { const o = orders.find(x => x.id === orderId); if (o) o.linkedCents = (o.linkedCents ?? 0) + cents; };
  /** Orders the other open rows are offered (any suggestion that lists them, a named_order's fit included), not counting row `self`. */
  const offeredToOthers = (self: number) => {
    const out = new Set<number>();
    for (const [rid, g] of sug) {
      if (rid === self) continue;
      if (g.kind === 'order') g.orderIds.forEach(o => out.add(o));
      else if (g.kind === 'split') out.add(g.orderId);
      else if (g.kind === 'named_order') out.add(g.fitOrderId);
    }
    return out;
  };
  for (const [id, sg] of [...sug]) {
    const t = hitTxn.get(id), mt = txnById.get(id);
    if (sg.kind !== 'named_order' || !t || !mt || ruled.has(id) || noRule.has(id)) continue;
    try {
      if (sg.orderId == null) {
        const pick = nearNumberPick({ t: mt, sg, orders, accounts: accts as MatchAccount[], noRule, txns: txns.filter(x => !ruled.has(x.id)), sug });
        if (pick == null) continue;
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: pick, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:order_number_near');
        addHeld(pick, Math.abs(t.amountCents));
        sug.delete(id); ruled.add(id);
        continue;
      }
      if (!sg.linked) continue;
      const held = await prisma.bankMatch.findMany({ where: { userId, kind: 'order_charge', refId: sg.orderId }, select: { txnId: true } });
      const xIds = [...new Set(held.map(h => h.txnId))];
      if (xIds.length !== 1) continue;
      const x = await prisma.bankTransaction.findFirst({ where: { id: xIds[0], userId }, include: { links: true, account: { select: { creditCardId: true } } } });
      if (!x) continue;
      const swap = namedSwap({
        t: mt, sg, orders, noRule: new Set([...noRule, ...(x.noRule ? [x.id] : [])]), offered: offeredToOthers(id),
        holders: [{ row: { id: x.id, accountId: x.bankAccountId, postedDate: x.postedDate, amountCents: x.amountCents, description: x.description, matchStatus: x.matchStatus, pending: x.pending, creditCardId: x.account.creditCardId }, links: x.links }],
      });
      if (!swap) continue;
      // A ledger entry this tracker posted for X is voided first, as Undo does; if that fails X is left alone.
      const rel = await releaseEntry(x.id, envDeps());
      if (!rel.ok) continue;
      await prisma.$transaction([
        prisma.bankMatch.deleteMany({ where: { userId, txnId: x.id } }),
        prisma.bankMatch.create({ data: { userId, txnId: x.id, kind: 'order_charge', refId: swap.bId, amountCents: Math.abs(x.amountCents), matchedBy: 'auto:named_swap', note: `Moved from order #${swap.aId} (${x.links[0].matchedBy})` } }),
        prisma.bankMatch.create({ data: { userId, txnId: t.id, kind: 'order_charge', refId: swap.aId, amountCents: Math.abs(t.amountCents), matchedBy: 'auto:order_number' } }),
        prisma.bankTransaction.update({ where: { id: t.id }, data: { matchStatus: 'matched', suggestion: null } }),
      ]);
      addHeld(swap.bId, Math.abs(x.amountCents));
      console.log(`[books] swapped order links: row ${x.id} and row ${t.id}`);
      sug.delete(id); ruled.add(id); ruled.add(x.id);
    } catch (e) { console.error('[books] named-order fix failed on row', id, e instanceof Error ? e.message : 'error'); }
  }
  // What the owner taught: every hand or rule link of a debit, of any kind, wherever it went (loadDebitLinks). Loaded once, when
  // a step needs it; the links written below are auto links, which never count.
  let debitLinksCache: DebitLink[] | null = null;
  const debitLinks = async () => (debitLinksCache ??= await loadDebitLinks(userId));
  // A transfer pair that is unique both ways and known (a description names the other account, or the user linked such a transfer
  // before) links at once.
  try {
    const loadHistory = async (): Promise<PastTransfer[]> => (await debitLinks()).map(l => ({
      debitAccountId: l.debitAccountId, creditAccountId: l.toAccountId, debitDesc: l.debitDesc, creditDesc: l.creditDesc, byHand: l.byHand, debitId: l.debitId, kind: l.kind,
    }));
    const pairs = uniqueTransferPairs(txns, accts as MatchAccount[]).filter(p => !ruled.has(p.aId) && !ruled.has(p.bId) && sug.get(p.aId)?.kind === 'transfer' && sug.get(p.bId)?.kind === 'transfer');
    if (pairs.length) {
      const history = await loadHistory();
      for (const p of transferAutoPicks(pairs, txns, accts as MatchAccount[], history, noRule)) {
        const a = hitTxn.get(p.aId), b = hitTxn.get(p.bId);
        if (!a || !b || cardSideIds.has(a.id) || cardSideIds.has(b.id)) continue;
        const abs = Math.abs(a.amountCents);
        try {
          await writeLinks(a.id, userId, [{ txnId: a.id, kind: 'transfer', refId: b.id, amountCents: abs }, { txnId: b.id, kind: 'transfer', refId: a.id, amountCents: abs }], 'matched', undefined, 'auto:transfer');
          sug.delete(a.id); sug.delete(b.id); ruled.add(a.id); ruled.add(b.id);
        } catch { /* stays suggested */ }
      }
    }
    // Card payments the step above cannot settle (no transfer history yet, or another payment of the same amount that week):
    // see cardPaymentPicks. Only rows offered as a transfer, or offered nothing, are taken; a card credit whose payer is already
    // linked as a card payment (card_side) stays in openRows as a competitor but is never linked again.
    const cardAccts = new Set(accts.filter(a => a.creditCardId != null).map(a => a.id));
    const openRows = txns.filter(t => !ruled.has(t.id));
    if (openRows.some(t => t.amountCents > 0 && cardAccts.has(t.accountId))) {
      const [history, nameRows, cardRows] = await Promise.all([
        loadHistory(),
        prisma.bankAccount.findMany({ where: { userId, creditCardId: { not: null } }, select: { id: true, name: true, creditCardId: true } }),
        prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true } }),
      ]);
      const cardName = new Map(cardRows.map(c => [c.id, c.name]));
      const names = new Map(nameRows.map(a => [a.id, [a.name, cardName.get(a.creditCardId!) ?? '']]));
      const asRival = (t: (typeof allTxnRows)[number]) => ({ id: t.id, accountId: t.bankAccountId, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, matchStatus: t.matchStatus, pending: t.pending });
      const pending = cardStepRivals(allTxnRows.map(asRival), linkedPending.map(asCopy), new Set(txns.map(t => t.id)));
      for (const p of cardPaymentPicks(openRows, accts as MatchAccount[], history, noRule, names, cardName, { pending, cardLastFours: plainLastFours })) {
        const a = hitTxn.get(p.aId), b = hitTxn.get(p.bId);
        if (!a || !b || !cardStepOpen(p, ruled, sug, cardSideIds)) continue;
        const abs = Math.abs(a.amountCents);
        try {
          await writeLinks(a.id, userId, [{ txnId: a.id, kind: 'transfer', refId: b.id, amountCents: abs }, { txnId: b.id, kind: 'transfer', refId: a.id, amountCents: abs }], 'matched', undefined, 'auto:card_payment');
          sug.delete(a.id); sug.delete(b.id); ruled.add(a.id); ruled.add(b.id);
        } catch { /* stays suggested */ }
      }
      // A transfer offer whose partner was just linked to another row has nothing left to offer.
      for (const [id, sg] of [...sug]) if (sg.kind === 'transfer' && ruled.has(sg.txnId)) sug.delete(id);
    }
  } catch (e) { console.error('[books] transfer auto-accept failed:', e instanceof Error ? e.message : 'error'); }
  // Amazon's own "Your Payments" rows (card, amount, day, order): a bank row on the same card for the same amount posted 0-3 days
  // later, unique both ways, links to that order. Only open rows are considered, so a manual link is never overwritten.
  try {
    const open = txns.filter(t => !ruled.has(t.id) && !noRule.has(t.id));
    for (const p of await amazonPaymentPicks(userId, open, accts as MatchAccount[], plainLastFours, taken, ties)) {
      const t = hitTxn.get(p.txnId);
      if (!t || ruled.has(t.id)) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: p.orderId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:amazon_payment'); sug.delete(t.id); ruled.add(t.id); } catch { /* stays suggested */ }
    }
  } catch (e) { console.error('[books] amazon payments failed:', e instanceof Error ? e.message : 'error'); }
  // The refund of a cancelled order's linked charge (suggestCancelRefunds): only with autoMatch on, one order, exact, and no other
  // credit fits that order. A Darkbloom cost's refund needs a mapped account (it posts a reversal).
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const [id, pick] of cancelRefundAutoPicks(sug)) {
      const t = hitTxn.get(id);
      if (!t || ruled.has(id) || noRule.has(id) || (pick.darkbloom && !mappedIds.has(t.bankAccountId))) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: cancelRefundKind(pick.darkbloom), refId: pick.orderId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:cancel_refund'); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
    }
  }
  // A credit that is to the cent one return's refund, and the only one offered it, links (autoMatch on).
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const [id, returnId] of refundAutoPicks(sug)) {
      const t = hitTxn.get(id);
      if (!t || ruled.has(id) || noRule.has(id)) continue;
      try { await assertReturnRoom(userId, returnId, Math.abs(t.amountCents)); await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_refund', refId: returnId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:refund'); sug.delete(id); ruled.add(id); } catch { /* stays suggested */ }
    }
  }
  // A closed set of interchangeable twins (N charges, N identical orders, nothing else in play) links one-to-one.
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const p of closedTwinPairs(txns, accts as MatchAccount[], orders, lastFours, taken)) {
      const sg = sug.get(p.txnId), t = hitTxn.get(p.txnId);
      if (!t || ruled.has(p.txnId) || noRule.has(p.txnId) || sg?.kind !== 'order' || sg.orderIds.length !== 1 || sg.orderIds[0] !== p.orderId) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: p.orderId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, p.single ? 'auto:single_order' : 'auto:twin'); sug.delete(p.txnId); ruled.add(p.txnId); } catch { /* stays suggested */ }
    }
  }
  // N same-amount charges and N identical orders posted days apart (closedSpreadPairs) link oldest to oldest.
  if ((await getSetting(userId, 'accounting.autoMatch'))?.value === 'true') {
    for (const p of closedSpreadPairs(txns, accts as MatchAccount[], orders, lastFours, taken)) {
      const sg = sug.get(p.txnId), t = hitTxn.get(p.txnId);
      if (!t || ruled.has(p.txnId) || noRule.has(p.txnId) || (sg && (sg.kind !== 'order' || !sg.orderIds.includes(p.orderId)))) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: p.orderId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:twin'); sug.delete(p.txnId); ruled.add(p.txnId); } catch { /* stays suggested */ }
    }
  }
  // A person who pays for an order (Order.paidBy): the one credit that names them for exactly what that order is owed.
  if (payouts) {
    const people = await prisma.order.findMany({ where: { userId, paidBy: { not: null }, cancelled: false, salePrice: { gt: 0 } } });
    const due = new Map(payouts.map(p => [p.orderId, p.openCents]));
    const open = txns.filter(t => depositAccountIds.has(t.accountId) && !ruled.has(t.id) && !noRule.has(t.id));
    for (const p of personPaymentPicks(open, people.map(o => ({ id: o.id, paidBy: o.paidBy!, day: laDay(o.orderDate), cents: due.get(o.id) ?? (o.bgPaidAmount == null ? cents(o.salePrice!) : 0) })))) {
      const t = hitTxn.get(p.txnId)!, o = people.find(x => x.id === p.orderId)!, a = mappedAccts.find(x => x.id === t.bankAccountId)!;
      try { await linkSalePayment(userId, { ...t, account: a }, o, 'auto:person'); sug.delete(t.id); ruled.add(t.id); } catch { /* stays open */ }
    }
  }
  // Deposits auto-accept with a known payee (or a group's own payment of that amount) and one exact answer; the orders are
  // claimed one deposit at a time. A payment the group's API reported links whether or not autoMatch is on: there is
  // nothing for the user to check. Others need autoMatch, unless the answer is certain (certainDepositOption: one exact option,
  // every order paid by the group on a real day close to the deposit, no other deposit could be it).
  if (payouts) {
    const autoOn = (await getSetting(userId, 'accounting.autoMatch'))?.value === 'true';
    const claimed = new Set<number>();
    const openBy = new Map(payouts.map(p => [p.orderId, p]));
    const wanted = new Map<number, Set<number>>(); // order id -> the open deposits that list it in an option
    for (const [id, sg] of sug) if (sg.kind === 'deposit') for (const o of sg.options) for (const p of o.parts) (wanted.get(p.orderId) ?? wanted.set(p.orderId, new Set()).get(p.orderId)!).add(id);
    for (const [id, sg] of [...sug]) {
      if (sg.kind !== 'deposit' || ruled.has(id) || noRule.has(id)) continue;
      const t = hitTxn.get(id);
      if (!t) continue;
      const opt = (autoOn || sg.fromGroup ? depositAutoOption(sg) : null) ?? certainDepositOption(sg, t.postedDate, openBy, o => (wanted.get(o)?.size ?? 0) > 1);
      if (!opt || opt.parts.some(p => claimed.has(p.orderId))) continue;
      try {
        await writeDepositLinks(userId, t.id, Math.abs(t.amountCents), t.description, opt.parts.map(p => openBy.get(p.orderId)!), 'auto:deposit', opt.parts, opt.bonusCents);
        for (const p of opt.parts) claimed.add(p.orderId);
        sug.delete(id); ruled.add(id);
      } catch { /* stays suggested */ }
    }
  }
  // A debit that pays a card whose own payment row is not imported: suggested as a card payment, linked at once only when
  // learned from the owner's own hand links (this exact text from this bank account, LEARN_MIN times, one card) and dated
  // before that card's history. Whether or not autoMatch is on.
  try {
    const cpRows = txns.filter(t => t.amountCents < 0 && !sug.has(t.id) && !noRule.has(t.id) && !ruled.has(t.id));
    for (const [id, pick] of await loadCardPaymentPicks(userId, cpRows, plainLastFours, cpRows.length ? await debitLinks() : [])) {
      const t = hitTxn.get(id);
      if (!t) continue;
      if (cardPaymentAuto(pick)) {
        try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'card_payment', refId: pick.suggestion.accountId, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:card_payment'); ruled.add(id); continue; } catch { /* stays suggested */ }
      }
      sug.set(id, pick.suggestion);
    }
    // A credit on a card that matches a debit already linked as a card payment: flagged, never linked here (it would post twice).
    const cardIds = new Set((await prisma.bankAccount.findMany({ where: { userId, creditCardId: { not: null } }, select: { id: true } })).map(a => a.id));
    const credits = txns.filter(t => t.amountCents > 0 && cardIds.has(t.accountId) && !ruled.has(t.id) && t.matchStatus !== 'matched' && t.matchStatus !== 'ignored');
    for (const [creditId, paymentId] of await loadCardSideFlags(userId, credits)) sug.set(creditId, { kind: 'card_side', paymentTxnId: paymentId });
  } catch (e) { console.error('[books] card payments failed:', e instanceof Error ? e.message : 'error'); }
  // Personal by precedent: a row like rows the user alone marked Personal (same account, sign, description). Two or more link at once,
  // one is suggested. Whether or not autoMatch is on. Runs last among the auto-links: a charge any order, transfer, deposit or
  // payment step could take must never become Personal first. It must stay after the card-payment step (PR #308) too.
  // Whose each last four is (an account's, a card's); a text naming a number owned by anyone but the row's own account or its card
  // is never Personal by itself (a payment to another card: the card-payment step may have refused it).
  const owned = new Map<string, Set<string>>();
  const own = (n: string, k: string) => (owned.get(n) ?? owned.set(n, new Set()).get(n)!).add(k);
  for (const a of accts) if (a.last4) own(a.last4, a.creditCardId != null ? `c:${a.creditCardId}` : `a:${a.id}`);
  for (const [cid, fs] of plainLastFours) for (const f of fs) own(f, `c:${cid}`);
  const namesOther = (accountId: number, description: string) => {
    const me = accts.find(a => a.id === accountId), mine = me?.creditCardId != null ? `c:${me.creditCardId}` : `a:${accountId}`;
    return lastFoursIn(description).some(n => [...(owned.get(n) ?? [])].some(k => k !== mine));
  };
  try {
    const rest = txns.filter(t => !sug.has(t.id) && !ruled.has(t.id) && !noRule.has(t.id) && !cardSideIds.has(t.id));
    if (rest.length) {
      const hist = await prisma.bankTransaction.findMany({
        where: { userId, matchStatus: { in: ['matched', 'ignored'] }, bankAccountId: { in: [...new Set(rest.map(t => t.accountId))] } },
        select: { id: true, bankAccountId: true, amountCents: true, description: true, matchStatus: true, links: { select: { kind: true, refId: true, amountCents: true, matchedBy: true } } },
      });
      const plan = precedentPlan(rest, hist.map(h => ({ id: h.id, accountId: h.bankAccountId, amountCents: h.amountCents, description: h.description, matchStatus: h.matchStatus, links: h.links })), [...new Set(orders.map(o => o.platform))], namesOther);
      for (const [id, prev] of plan.suggest) sug.set(id, { kind: 'personal_like', txnId: prev, count: 1 });
      for (const id of plan.auto) {
        const t = hitTxn.get(id);
        if (!t) continue;
        try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:precedent'); ruled.add(id); } catch { /* stays open */ }
      }
    }
  } catch (e) { console.error('[books] precedent failed:', e instanceof Error ? e.message : 'error'); }
  // A credit on an interest-bearing account whose text says interest links as interest at once (matchedBy auto:interest; Undo sticks via
  // noRule). Only a plain asset account counts: one with a ledger account, no card link and no card's last 4 (a card or loan credit
  // such as an interest-charge reversal is not income). It runs after the transfer, precedent and every other step and takes no row
  // that already has a suggestion or link of any kind. An account where the user has ever linked an interest-text credit as
  // something else (Personal, ...) is left to the user.
  try {
    const assetIds = new Set((await prisma.ledgerAccount.findMany({ where: { userId, type: 'asset' }, select: { id: true } })).map(l => l.id));
    const cardLast4 = new Set<string>();
    for (const s4 of lastFours.values()) for (const l of s4) cardLast4.add(l);
    const eligible = interestAccountIds(accts, cardLast4, assetIds);
    const eligList = [...eligible];
    const prior = eligList.length ? await prisma.bankMatch.findMany({ where: { userId, matchedBy: 'user', kind: { not: 'interest' }, txn: { bankAccountId: { in: eligList }, amountCents: { gt: 0 } } }, select: { txn: { select: { bankAccountId: true, description: true } } } }) : [];
    const declined = new Set([...prior.filter(p => INTEREST_TEXT.test(p.txn.description)).map(p => p.txn.bankAccountId), ...askInterestIds]);
    const skip = new Set<number>([...noRule, ...ruled, ...cardSideIds, ...sug.keys()]);
    for (const id of interestAutoPicks(txns, { mappedIds: eligible, skip, declinedAccountIds: declined, accounts: accts })) {
      const t = hitTxn.get(id);
      if (!t) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'interest', refId: 0, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:interest'); ruled.add(id); } catch { /* stays open */ }
    }
  } catch (e) { console.error('[books] interest auto-link failed:', e instanceof Error ? e.message : 'error'); }
  // A debit naming the utility payee (setting accounting.utilityPayee; unset = off) links as a utility payment (matchedBy auto:utility; Undo sticks via noRule).
  try {
    const payee = (await getSetting(userId, UTILITY_PAYEE_KEY))?.value;
    for (const id of utilityAutoPicks(txns, { payee, mappedIds, skip: new Set<number>([...noRule, ...ruled, ...cardSideIds, ...sug.keys()]) })) {
      const t = hitTxn.get(id);
      if (!t) continue;
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'utility', refId: 0, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:utility'); ruled.add(id); } catch { /* stays open */ }
    }
  } catch (e) { console.error('[books] utility auto-link failed:', e instanceof Error ? e.message : 'error'); }
  // An account marked Personal: what nothing above claimed is private money. A week's wait lets a late order, payout or other side claim it first.
  const privateIds = new Set(mappedAccts.filter(a => a.personal).map(a => a.id)), settled = addDays(laDay(new Date()), -7);
  for (const t of txns) {
    const sg = sug.get(t.id);
    if (!privateIds.has(t.accountId) || t.postedDate > settled || (sg && sg.kind !== 'personal_like') || ruled.has(t.id) || noRule.has(t.id) || cardSideIds.has(t.id) || namesOther(t.accountId, t.description)) continue;
    try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: Math.abs(t.amountCents) }], 'matched', undefined, 'auto:account'); sug.delete(t.id); ruled.add(t.id); } catch { /* stays open */ }
  }
  const ops = [];
  // Pending rows and posted copies left out above: no suggestion of their own.
  for (const t of allTxnRows) if ((t.pending || copies.has(t.id)) && (t.matchStatus !== 'unmatched' || t.suggestion != null)) ops.push(prisma.bankTransaction.update({ where: { id: t.id }, data: { matchStatus: 'unmatched', suggestion: null } }));
  for (const t of txnRows) {
    if (ruled.has(t.id)) continue;
    const s = sug.get(t.id);
    const json = s ? JSON.stringify(s) : null;
    const status = s ? 'suggested' : 'unmatched';
    if (t.matchStatus !== status || t.suggestion !== json) ops.push(prisma.bankTransaction.update({ where: { id: t.id }, data: { matchStatus: status, suggestion: json } }));
  }
  if (ops.length) await prisma.$transaction(ops);
  return { suggested: sug.size, ruled: ruled.size };
}

export const runMatching = (userId: number) => exclusive(userId, () => runMatchingInner(userId));

export type MatchAction =
  | { action: 'accept'; orderId?: number; txnIds?: number[]; returnId?: number; orderIds?: number[] }
  /** Link by hand: a charge to an order (by id or order number), a credit to a return (by id, or the order's only open one). */
  | { action: 'link'; orderId?: number; orderNumber?: string; returnId?: number }
  | { action: 'ignore'; duplicate?: boolean }
  | { action: 'personal' }
  /** Pair by hand with another account's row: money out of one, the same amount into the other. */
  | { action: 'transfer'; partnerId: number }
  /** A debit on a bank account that paid one of your cards, whose own payment row is not imported (cardPayments.ts). */
  | { action: 'card_payment'; cardAccountId: number }
  /** Make a cost entry from this debit (paid from the row's account) and link the row as `cost`. */
  | { action: 'cost'; category: string; business?: string; vendor?: string; purpose?: string; businessPct?: number }
  | { action: 'reset' }
  /** Link a debit to ONE unpaid commission owed (lib/books/commission.ts): marks it paid. The amounts must be equal. */
  | { action: 'commission'; commissionId: number }
  /** Split an open row into parts (order / return, Personal, cost entry) that add up to its amount. `parts` is checked by checkSplit. */
  | { action: 'split'; parts: unknown }
  /**
   * Link a credit to payout orders by hand (any number of orders; the deposit may cover less than they are owed). `parts`
   * (optional) gives each order's cents, for a group payment that paid part of an order; with them, `bonusCents` is
   * BuyingGroup's pre-scan bonus (at most 5 cents an order). Parts and bonus must add up to the deposit.
   */
  | { action: 'deposit'; orderIds: number[]; parts?: unknown; bonusCents?: number }
  /** One link on a mapped account (lib/books/bank/moves.ts): a Darkbloom payout, top-up or cost, or interest earned. */
  | { action: MoveAction }
  /** Classify the shortfall of a deposit linked to payouts. */
  | { action: 'shortfall'; choice: 'fee' | 'returns' | 'more' };

type Link = { txnId: number; kind: string; refId: number; amountCents: number; note?: string };

/** A whole receipt's charge: the order's part and the rest of the trip Personal (the Personal link is left out when it is 0). */
function receiptSplitLinks(txnId: number, s: { orderId: number; orderCents: number; personalCents: number }): Link[] {
  const links: Link[] = [{ txnId, kind: 'order_charge', refId: s.orderId, amountCents: s.orderCents }];
  if (s.personalCents > 0) links.push({ txnId, kind: 'personal', refId: 0, amountCents: s.personalCents, note: 'Rest of the receipt' });
  return links;
}

/**
 * The TOTAL read off each receipt photo on these orders: photos OCR took for a receipt, or marked as one, and never
 * marked not a receipt. A photo with no TOTAL read is left out.
 */
async function loadReceiptTotals(userId: number, orderIds: Set<number>): Promise<MatchReceipt[]> {
  if (!orderIds.size) return [];
  const rows = await prisma.photoOcr.findMany({
    where: { status: 'done', receipt: { not: null }, attachment: { orderId: { not: null }, order: { userId } }, OR: [{ kind: 'receipt' }, { attachment: { receipt: true } }] },
    select: { receipt: true, attachment: { select: { orderId: true, receipt: true } } },
  });
  const out: MatchReceipt[] = [];
  for (const r of rows) {
    const orderId = r.attachment.orderId;
    if (orderId == null || !orderIds.has(orderId) || r.attachment.receipt === false) continue;
    let p: { total?: unknown; date?: unknown } | null = null;
    try { p = JSON.parse(r.receipt ?? 'null'); } catch { p = null; }
    const total = typeof p?.total === 'number' && Number.isFinite(p.total) && p.total > 0 ? cents(p.total) : 0;
    if (total <= 0) continue;
    out.push({ orderId, totalCents: total, date: typeof p?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.date) ? p.date : null });
  }
  return out;
}
/** Warehouse receipts the extension read (CostcoReceipt): the TOTAL for each open order with that receipt number, and the receipts no order has. */
async function loadWarehouseReceipts(userId: number, openOrders: MatchOrder[]): Promise<{ totals: MatchReceipt[]; stray: StrayReceipt[] }> {
  const rows = (await prisma.costcoReceipt.findMany({ select: { transactionBarcode: true, total: true, receiptData: true, orderId: true } }))
    .flatMap(r => { const rc = costcoReceiptNumber(r.transactionBarcode); return rc ? [{ ...r, ...rc, totalCents: cents(r.total) }] : []; });
  if (!rows.length) return { totals: [], stray: [] };
  const totals = openOrders.flatMap(o => {
    const n = normalizeReceiptNumber(o.orderNumber), r = rows.find(x => x.orderId === o.id || x.transactionBarcode === n);
    return r && r.totalCents > 0 ? [{ orderId: o.id, totalCents: r.totalCents, date: r.day }] : [];
  });
  const owned = new Set((await prisma.order.findMany({ where: { orderNumber: { in: rows.map(r => r.transactionBarcode) } }, select: { orderNumber: true } })).map(o => o.orderNumber));
  const brands = await prisma.giftCard.findMany({ where: { order: { userId } }, select: { merchant: true }, distinct: ['merchant'] });
  const known = brands.map(b => b.merchant);
  const stray = rows.filter(r => r.orderId == null && !owned.has(r.transactionBarcode)).map(r => {
    let data: ReceiptData | null = null;
    try { data = JSON.parse(r.receiptData); } catch { data = null; }
    return { warehouse: r.warehouse, day: r.day, totalCents: r.totalCents, gifts: receiptGifts(data, known) };
  });
  return { totals, stray };
}
const sameSet = (a: number[], b: number[]) => a.length === b.length && [...a].sort((x, y) => x - y).join() === [...b].sort((x, y) => x - y).join();

/** Deposit parts given by hand: one { orderId, cents } per chosen order, in whole cents above 0. */
function depositParts(raw: unknown, orderIds: number[]): DepositPart[] {
  const ok = Array.isArray(raw) && raw.length > 0 && raw.every(p => p && typeof p === 'object'
    && Number.isInteger((p as DepositPart).orderId) && Number.isInteger((p as DepositPart).cents) && (p as DepositPart).cents > 0);
  const parts = ok ? (raw as DepositPart[]).map(p => ({ orderId: p.orderId, cents: p.cents })) : [];
  if (!ok || !sameSet(parts.map(p => p.orderId), [...new Set(orderIds)])) throw new HttpError(400, 'parts: one { orderId, cents } per chosen order, in whole cents above 0');
  return parts;
}

/** Re-run the reconcile (orders, costs, bank rows) when bank posting is on. Inside the caller's lock. */
/** A row whose one link is a Personal mark with no order: it can be marked as business without an undo first (writeLinks replaces the mark). */
async function plainPersonal(userId: number, txnId: number) {
  const links = await prisma.bankMatch.findMany({ where: { userId, txnId }, select: { kind: true, refId: true } });
  return links.length === 1 && links[0].kind === 'personal' && links[0].refId === 0;
}

async function postAfterChange(userId: number) {
  if (await bankPostingEnabled(userId)) await reconcileInner(userId, new Date());
}

/**
 * Accept / ignore / personal / reset one transaction. Writes BankMatch links (never the old matchedOrderId /
 * matchedTxnId columns). With accounting.bankPosting on, the books are reconciled right after, in the same lock.
 */
export async function applyMatchAction(userId: number, txnId: number, act: MatchAction, ledger?: LedgerDeps) {
  return exclusive(userId, async () => {
    const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, userId }, include: { account: { select: { id: true, creditCardId: true, last4: true, ledgerAccountId: true } } } });
    if (!t) throw new HttpError(404, 'not found');
    const abs = Math.abs(t.amountCents);
    const open = (x: { matchStatus: string }) => x.matchStatus === 'unmatched' || x.matchStatus === 'suggested';
    if (act.action === 'reset') {
      await assertNoDependentRefund(userId, t.id);
      // A ledger entry this tracker posted for the row is voided first; if that fails nothing is undone, so Undo can be pressed again.
      const rel = await releaseEntry(t.id, ledger ?? envDeps());
      if (!rel.ok) throw new HttpError(rel.status, rel.error);
      if (await resetLinks(userId, t.id)) await reconcileInner(userId, new Date()); // a cost entry made from this row is voided: reverse it
    } else if (act.action === 'ignore') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      if (isMapped(t.account) && !act.duplicate) {
        throw new HttpError(409, 'this account is in your books, so ignoring a row would hide real money; use Personal, link it, or mark it a duplicate');
      }
      await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'ignore', refId: 0, amountCents: abs }], 'ignored', act.action === 'ignore' && act.duplicate ? 'duplicate' : undefined);
    } else if (act.action === 'personal') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: abs }], 'matched');
    } else if (act.action === 'transfer') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      const p = await prisma.bankTransaction.findFirst({ where: { id: act.partnerId, userId } });
      const why = transferRefusal(t, p);
      if (why) throw new HttpError(p && !open(p) ? 409 : 400, why);
      await writeLinks(t.id, userId, [
        { txnId: t.id, kind: 'transfer', refId: p!.id, amountCents: abs },
        { txnId: p!.id, kind: 'transfer', refId: t.id, amountCents: abs },
      ], 'matched');
    } else if (act.action === 'card_payment') {
      const cardId = cardAccountIdOf(act.cardAccountId); // before any lookup: a missing id must not match the user's first account
      if (cardId == null) throw new HttpError(400, 'cardAccountId: a card account id (a whole number above 0)');
      const target = await prisma.bankAccount.findFirst({ where: { id: cardId, userId }, select: { creditCardId: true } });
      const why = cardPaymentRefusal(t, target);
      if (why) throw new HttpError(why.status, why.error);
      await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'card_payment', refId: cardId, amountCents: abs }], 'matched');
    } else if (act.action === 'cost') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      if (t.amountCents >= 0) throw new HttpError(400, 'a cost entry comes from a debit');
      // bloom-ledger keeps Darkbloom's costs and the books read them from there: a cost entry here would count it twice
      if (act.business === 'darkbloom') throw new HttpError(400, 'Darkbloom costs go to bloom-ledger: use "Darkbloom purchase" on the order, or "Darkbloom cost: post to ledger"');
      const cost = await createCostFromRow(userId, t.id, act);
      await linkCost(userId, t.id, cost.id, abs, 'user');
      await reconcileInner(userId, new Date()); // the cost entry posts whether or not bank posting is on
    } else if (act.action === 'commission') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      const c = Number.isInteger(act.commissionId) ? await prisma.orderCommission.findFirst({ where: { id: act.commissionId, userId } }) : null;
      const on = await booksEnabled(userId);
      const why = commissionLinkRefusal({
        txnAmountCents: t.amountCents, mapped: isMapped(t.account), commission: c,
        txnDay: t.postedDate, goLive: await getGoLive(userId), bankPostingOff: on && !(await bankPostingEnabled(userId)),
        alreadyPaid: c != null && await prisma.bankMatch.count({ where: { userId, kind: COMMISSION_KIND, refId: c.id } }) > 0,
      });
      if (why) throw new HttpError(why.status, why.error);
      await writeLinks(t.id, userId, [{ txnId: t.id, kind: COMMISSION_KIND, refId: c!.id, amountCents: abs }], 'matched');
    } else if (act.action === 'split') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      await splitRow(userId, t, act.parts);
    } else if (isMove(act.action)) {
      if (!open(t) && !(await plainPersonal(userId, t.id))) throw new HttpError(409, 'this transaction is already linked; undo it first');
      const why = moveRefusal(act.action, t.amountCents, isMapped(t.account));
      if (why) throw new HttpError(why.status, why.error);
      await writeLinks(t.id, userId, [{ txnId: t.id, kind: act.action, refId: 0, amountCents: abs }], 'matched');
    } else if (act.action === 'deposit') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      const parts = act.parts === undefined ? undefined : depositParts(act.parts, act.orderIds ?? []);
      // the bonus is never assumed: it is whatever the deposit holds above what the orders were paid, 0 or more; the cap is 5 cents a tracking number
      const bonus = act.bonusCents ?? 0;
      if (bonus !== 0 && !parts) throw new HttpError(400, 'a bonus needs the parts');
      if (parts && (!Number.isInteger(bonus) || bonus < 0)) throw new HttpError(400, 'a bonus is 0 or more cents'); // the cap (5 cents a tracking number) is checked in writeDepositLinks
      if (parts && t.amountCents > 0 && parts.reduce((a, p) => a + p.cents, 0) + bonus !== t.amountCents) throw new HttpError(400, 'the parts and the bonus must add up to the deposit');
      await linkDeposit(userId, t, act.orderIds, 'user', parts, bonus, parts !== undefined);
    } else if (act.action === 'shortfall') {
      await classifyShortfall(userId, t.id, act.choice);
    } else if (act.action === 'link') {
      if (!open(t)) throw new HttpError(409, 'this transaction is already linked; undo it first');
      if (t.amountCents < 0) {
        const o = await findOrder(userId, act);
        if (o.cancelled) throw new HttpError(409, 'that order is cancelled');
        if (!await orderCardOkForAccount(userId, t.bankAccountId, o.cardId)) {
          throw new HttpError(409, "that order is on a different card; change the order's card first");
        }
        await assertOrderOpen(userId, o.id);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: o.id, amountCents: abs }], 'matched');
      } else if (t.amountCents > 0) {
        // A credit is a return's refund, or, for an order with no return, the sale's payment.
        const o = act.returnId == null ? await findOrder(userId, act) : null;
        // The refund of a cancelled order's linked charge. With no linked charge the credit takes its old path (sale payment / return).
        const held = o?.cancelled ? await prisma.bankMatch.findMany({ where: { userId, refId: o.id, kind: { in: CANCEL_CHARGE_KINDS } }, select: { kind: true } }) : [];
        if (o?.cancelled && held.length) {
          const darkbloom = held.some(h => h.kind === 'darkbloom_cost');
          if (darkbloom && !isMapped(t.account)) throw new HttpError(409, 'this account is not in your books; map it first');
          if (!await orderCardOkForAccount(userId, t.bankAccountId, o.cardId)) throw new HttpError(409, "that order is on a different card; change the order's card first");
          await assertCancelRefundRoom(userId, o.id, abs);
          await writeLinks(t.id, userId, [{ txnId: t.id, kind: cancelRefundKind(darkbloom), refId: o.id, amountCents: abs }], 'matched');
        } else if (o && await prisma.orderReturn.count({ where: { orderId: o.id } }) === 0) await linkSalePayment(userId, t, o);
        else {
          const returnId = act.returnId ?? await pickReturn(userId, o!.id, abs);
          const retOrder = await prisma.orderReturn.findFirst({ where: { id: returnId, order: { userId } }, select: { order: { select: { cardId: true } } } });
          if (retOrder && !await orderCardOkForAccount(userId, t.bankAccountId, retOrder.order.cardId)) throw new HttpError(409, "that order is on a different card; change the order's card first");
          await assertReturnRoom(userId, returnId, abs);
          await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_refund', refId: returnId, amountCents: abs }], 'matched');
        }
      } else throw new HttpError(400, 'a zero row has nothing to link');
    } else {
      let s: { kind?: string; txnId?: number; accountId?: number; orderIds?: number[]; numbers?: (string | null)[]; orderId?: number; subsets?: number[][]; returns?: { returnId: number; orderId: number }[]; options?: CashbackOption[]; gifts?: unknown[] } | null = null;
      try { s = t.suggestion ? JSON.parse(t.suggestion) : null; } catch { s = null; }
      if (t.matchStatus !== 'suggested' || !s) throw new HttpError(409, 'nothing suggested for this transaction');
      if ((s.kind === 'transfer' || s.kind === 'pair') && s.txnId != null) {
        const other = await prisma.bankTransaction.findFirst({ where: { id: s.txnId, userId } });
        if (!other || !open(other)) throw new HttpError(409, 'the other side is no longer open');
        if (Math.abs(other.amountCents) !== abs || Math.sign(other.amountCents) === Math.sign(t.amountCents)) throw new HttpError(400, 'the two sides must be equal and opposite');
        const kind = s.kind === 'transfer' ? 'transfer' : 'reversal_pair';
        await writeLinks(t.id, userId, [
          { txnId: t.id, kind, refId: other.id, amountCents: abs },
          { txnId: other.id, kind, refId: t.id, amountCents: abs },
        ], 'matched');
      } else if (s.kind === 'card_payment' && s.accountId != null) {
        const target = await prisma.bankAccount.findFirst({ where: { id: s.accountId, userId }, select: { creditCardId: true } });
        const why = cardPaymentRefusal(t, target);
        if (why) throw new HttpError(why.status, why.error);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'card_payment', refId: s.accountId, amountCents: abs }], 'matched');
      } else if (s.kind === 'personal_like' || (s.kind === 'costco_receipt' && s.gifts?.length === 0)) {
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: 0, amountCents: abs }], 'matched');
      } else if (s.kind === 'order' && s.orderIds?.length) {
        const pick = act.action === 'accept' ? (act.orderId ?? (s.orderIds.length === 1 ? s.orderIds[0] : null)) : null;
        if (pick == null || !s.orderIds.includes(pick)) throw new HttpError(400, 'choose one of the suggested orders');
        await assertOrderOpen(userId, pick);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_charge', refId: pick, amountCents: abs }], 'matched');
      } else if (s.kind === 'darkbloom_cost' && s.orderIds?.length) {
        const pick = act.action === 'accept' ? (act.orderId ?? (s.orderIds.length === 1 ? s.orderIds[0] : null)) : null;
        if (pick == null || !s.orderIds.includes(pick)) throw new HttpError(400, 'choose one of the suggested orders');
        const why = moveRefusal('darkbloom_cost', t.amountCents, isMapped(t.account));
        if (why) throw new HttpError(why.status, why.error);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'darkbloom_cost', refId: pick, amountCents: abs, note: 'Darkbloom purchase' }], 'matched');
      } else if (s.kind === 'personal_order' && s.orderIds?.length) {
        const pick = act.action === 'accept' ? (act.orderId ?? (s.orderIds.length === 1 ? s.orderIds[0] : null)) : null;
        if (pick == null || !s.orderIds.includes(pick)) throw new HttpError(400, 'choose one of the suggested orders');
        const num = s.numbers?.[s.orderIds.indexOf(pick)] ?? `#${pick}`;
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'personal', refId: pick, amountCents: abs, note: `Blocked order ${num}` }], 'matched');
      } else if (s.kind === 'split' && s.orderId != null && s.subsets?.length) {
        const pick = act.action === 'accept' && act.txnIds ? act.txnIds : s.subsets.length === 1 ? s.subsets[0] : null;
        if (!pick || !s.subsets.some(x => sameSet(x, pick))) throw new HttpError(400, 'choose one of the suggested sets of charges');
        await assertOrderOpen(userId, s.orderId);
        const rows = await prisma.bankTransaction.findMany({ where: { userId, id: { in: pick } } });
        if (rows.length !== pick.length || !rows.every(open)) throw new HttpError(409, 'one of those charges is no longer open');
        for (const r of rows) await writeLinks(r.id, userId, [{ txnId: r.id, kind: 'order_charge', refId: s.orderId, amountCents: Math.abs(r.amountCents) }], 'matched');
      } else if (s.kind === 'receipt_split' && s.orderId != null) {
        const rs = s as unknown as Extract<Suggestion, { kind: 'receipt_split' }>;
        if (rs.orderCents + rs.personalCents !== abs) throw new HttpError(409, 'that suggestion no longer fits this charge');
        const o = await findOrder(userId, { orderId: rs.orderId });
        if (o.cancelled) throw new HttpError(409, 'that order is cancelled');
        await assertOrderOpen(userId, o.id);
        await writeLinks(t.id, userId, receiptSplitLinks(t.id, rs), 'matched', undefined, 'user', true);
      } else if (s.kind === 'refund' && s.returns?.length) {
        const pick = act.action === 'accept' ? (act.returnId ?? (s.returns.length === 1 ? s.returns[0].returnId : null)) : null;
        if (pick == null || !s.returns.some(r => r.returnId === pick)) throw new HttpError(400, 'choose one of the suggested returns');
        await assertReturnRoom(userId, pick, abs);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'order_refund', refId: pick, amountCents: abs }], 'matched');
      } else if (s.kind === 'cancel_refund' && (s as unknown as Extract<Suggestion, { kind: 'cancel_refund' }>).orders?.length) {
        const offered = (s as unknown as Extract<Suggestion, { kind: 'cancel_refund' }>).orders;
        const pick = act.action === 'accept' ? (act.orderId != null ? offered.find(o => o.orderId === act.orderId) : offered.length === 1 ? offered[0] : undefined) : undefined;
        if (!pick) throw new HttpError(400, 'choose one of the suggested orders');
        // The suggestion can be stale: the order must still be cancelled and charged, and the kind follows its links now.
        const now = await prisma.order.findFirst({ where: { id: pick.orderId, userId }, select: { cancelled: true } });
        const heldNow = now?.cancelled ? await prisma.bankMatch.findMany({ where: { userId, refId: pick.orderId, kind: { in: CANCEL_CHARGE_KINDS } }, select: { kind: true } }) : [];
        if (!heldNow.length) throw new HttpError(409, 'that suggestion is stale: the order is no longer a cancelled, charged order');
        const darkbloomNow = heldNow.some(h => h.kind === 'darkbloom_cost');
        if (darkbloomNow && !isMapped(t.account)) throw new HttpError(409, 'this account is not in your books; map it first');
        await assertCancelRefundRoom(userId, pick.orderId, abs);
        await writeLinks(t.id, userId, [{ txnId: t.id, kind: cancelRefundKind(darkbloomNow), refId: pick.orderId, amountCents: abs }], 'matched');
      } else if (s.kind === 'cashback' && s.options?.length) {
        const opts = s.options;
        const ids = act.action === 'accept' ? act.orderIds : undefined;
        const pick = act.action !== 'accept' ? undefined
          : ids ? opts.find(o => sameSet(o.units.map(u => u.orderId), ids))
          : act.orderId != null ? opts.find(o => o.units.some(u => u.orderId === act.orderId))
          : opts.length === 1 ? opts[0] : undefined;
        if (!pick) throw new HttpError(400, 'choose one of the suggested orders');
        await writeCashbackLinks(t.id, userId, pick, abs, 'user');
      } else if (s.kind === 'deposit' && (s.options as unknown as DepositOption[] | undefined)?.length) {
        const opts = s.options as unknown as DepositOption[];
        const ids = act.action === 'accept' ? act.orderIds : undefined;
        const pick = ids ? opts.find(o => sameSet(o.parts.map(p => p.orderId), ids)) : opts.length === 1 ? opts[0] : undefined;
        if (!pick) throw new HttpError(400, 'choose one of the suggested sets of orders');
        await linkDeposit(userId, t, pick.parts.map(p => p.orderId), 'user', pick.parts, pick.bonusCents);
      } else throw new HttpError(409, 'nothing suggested for this transaction');
    }
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return { ok: true };
  });
}

/**
 * Split an open row: every part is checked first, then cost entries are made for the cost parts and all the links are written in
 * one transaction (a failure deletes the costs just made). An order part counts toward that order's linked charges; the row posts
 * only its Personal part (the orders and costs post themselves).
 */
async function splitRow(userId: number, t: { id: number; bankAccountId: number; amountCents: number; account: { creditCardId: number | null } }, raw: unknown) {
  const credit = t.amountCents > 0;
  if (t.amountCents === 0) throw new HttpError(400, 'a zero row has nothing to split');
  const chk = checkSplit(raw, Math.abs(t.amountCents), credit, COST_CATEGORIES);
  if (!chk.ok) throw new HttpError(400, chk.error);
  const links: Link[] = [], costs: SplitPart[] = [];
  const orderLinks: { refId: number; amountCents: number }[] = [];
  for (const p of chk.parts) {
    if (p.kind === 'personal') links.push({ txnId: t.id, kind: 'personal', refId: 0, amountCents: p.cents });
    else if (p.kind === 'cost') costs.push(p);
    else if (!credit) {
      const o = await findOrder(userId, p);
      if (o.cancelled) throw new HttpError(409, `order #${o.id} is cancelled`);
      if (!await orderCardOkForAccount(userId, t.bankAccountId, o.cardId)) throw new HttpError(409, `order #${o.id} is on a different card; change the order's card first`);
      await assertOrderOpen(userId, o.id);
      orderLinks.push({ refId: o.id, amountCents: p.cents });
    } else {
      const returnId = p.returnId ?? await pickReturn(userId, (await findOrder(userId, p)).id, p.cents);
      orderLinks.push({ refId: returnId, amountCents: p.cents });
    }
  }
  const pendingByOrder = new Map<number, number>();
  for (const l of mergeLinks(orderLinks.map(x => ({ ...x, kind: credit ? 'order_refund' : 'order_charge' })))) {
    if (credit) await assertReturnRoom(userId, l.refId, l.amountCents, pendingByOrder);
    links.push({ txnId: t.id, ...l });
  }
  const made: number[] = [];
  try {
    for (const c of costs) {
      const cost = await createCostFromRow(userId, t.id, { category: c.category!, business: c.business, vendor: c.vendor, purpose: c.purpose, businessPct: c.businessPct, amountCents: c.cents });
      made.push(cost.id);
      links.push({ txnId: t.id, kind: 'cost', refId: cost.id, amountCents: c.cents });
    }
    await writeLinks(t.id, userId, links, 'matched', undefined, 'user', true);
  } catch (e) {
    if (made.length) await prisma.costEntry.deleteMany({ where: { userId, id: { in: made } } }).catch(() => undefined);
    throw e;
  }
  if (made.length) await reconcileInner(userId, new Date()); // cost entries post whether or not bank posting is on
}

/** Link a credit to payout orders: checks the credit and the orders, shares the cash, learns the payee. Inside the caller's lock. */
async function linkDeposit(userId: number, t: { id: number; amountCents: number; description: string; account: { creditCardId: number | null; ledgerAccountId: number | null } }, orderIds: number[], by: string, exact?: DepositPart[], bonusCents?: number, strict = false) {
  if (t.amountCents <= 0) throw new HttpError(400, 'a deposit is a credit');
  if (t.account.ledgerAccountId == null || t.account.creditCardId != null) throw new HttpError(409, 'this account is not a bank account in your books; map it first');
  const ids = [...new Set(orderIds ?? [])];
  if (ids.length === 0) throw new HttpError(400, 'choose the orders this deposit paid');
  const { all } = await loadPayoutOrders(userId);
  const by2 = new Map(all.map(p => [p.orderId, p]));
  const picks = ids.map(id => by2.get(id));
  // a negative part (a fee clawed back from an order an earlier deposit paid) needs only a paid order, whose open amount is spent
  const clawback = new Set((exact ?? []).filter(e => e.cents < 0).map(e => e.orderId));
  if (picks.some((p, i) => !p || (p.openCents <= 0 && !clawback.has(ids[i])))) throw new HttpError(409, 'one of those orders is not paid and waiting for a deposit');
  // parts given by hand are used as given or refused, never spread pro rata instead
  if (strict && exact?.some(e => e.cents > by2.get(e.orderId)!.openCents)) throw new HttpError(409, 'a part is more than that order is still owed');
  await writeDepositLinks(userId, t.id, t.amountCents, t.description, picks as MatchPayout[], by, exact, bonusCents);
}

/** The bonus BuyingGroup's own feed credited in a payment of exactly this many cents (0 when none is stored). */
async function bgBonusOf(userId: number, cents: number): Promise<number> {
  const r = await prisma.groupPayment.aggregate({ where: { userId, group: 'bg', amountCents: cents, bonusCents: { not: null } }, _max: { bonusCents: true } });
  return r._max.bonusCents ?? 0;
}

/**
 * Payout links, one per order, adding up to the deposit; what the deposit leaves of an order's open amount goes in the link's
 * note as `short=` for the Shortfalls tab. Learns the payee when all the orders are one buyer's.
 */
async function writeDepositLinks(userId: number, txnId: number, abs: number, description: string, picks: { orderId: number; buyerId: number | null; openCents: number; trackings?: number }[], by: string, exact?: DepositPart[], bonusCents = 0) {
  // `bonusCents` (BuyingGroup's pre-scan bonus): the orders keep their full amounts as payout links and the bonus is its own
  // `payout_bonus` link on the first order, posted to Other income. It needs the exact parts, and at most 5 cents per order.
  if (bonusCents !== 0) {
    if (!Number.isInteger(bonusCents) || bonusCents < 1 || !exact || bonusCents > bonusCap(exact.map(e => picks.find(p => p.orderId === e.orderId) ?? {}), await bgBonusOf(userId, abs)) || exact.reduce((a, p) => a + p.cents, 0) + bonusCents !== abs
      || !exact.every(e => (picks.find(p => p.orderId === e.orderId)?.openCents ?? -1) >= e.cents)) throw new HttpError(409, 'that bonus suggestion no longer fits this deposit');
    const sorted = [...exact].sort((a, b) => a.orderId - b.orderId);
    await writeLinks(txnId, userId, [
      ...sorted.map(p => ({ txnId, kind: 'payout', refId: p.orderId, amountCents: p.cents, note: shortNote(picks.find(x => x.orderId === p.orderId)!.openCents - p.cents) })),
      { txnId, kind: 'payout_bonus', refId: sorted[0].orderId, amountCents: bonusCents },
    ], 'matched', undefined, by);
    const bs = new Set(picks.map(p => p.buyerId));
    if (bs.size === 1) await learnAlias(userId, description, [...bs][0]);
    return;
  }
  // `exact`: the suggestion's per-order cents (a group's own payment, or what the group actually paid per order); use it when it adds up to the deposit and fits each order's open amount.
  const fits = exact && exact.reduce((a, p) => a + p.cents, 0) === abs && exact.every(e => (picks.find(p => p.orderId === e.orderId)?.openCents ?? -1) >= e.cents);
  const parts = fits ? exact : allocateDeposit(abs, picks.map(p => ({ orderId: p.orderId, openCents: p.openCents })));
  if (!parts) throw new HttpError(409, `those orders are owed less than this deposit (${picks.reduce((a, p) => a + p.openCents, 0)} of ${abs} cents)`);
  const open = new Map(picks.map(p => [p.orderId, p.openCents]));
  await writeLinks(txnId, userId, parts.map(p => ({ txnId, kind: 'payout', refId: p.orderId, amountCents: p.cents, note: p.cents > 0 ? shortNote(open.get(p.orderId)! - p.cents) : undefined })), 'matched', undefined, by);
  const buyers = new Set(picks.map(p => p.buyerId));
  if (buyers.size === 1) await learnAlias(userId, description, [...buyers][0]);
}

/** Classify a deposit's shortfall (replaces an earlier choice): fee, returns, or more coming. Wrong match is the ordinary undo. */
async function classifyShortfall(userId: number, txnId: number, choice: string) {
  if (choice !== 'fee' && choice !== 'returns' && choice !== 'more') throw new HttpError(400, 'choose fee, returns or more coming');
  // The open amounts per order (all deposits counted), not the notes written when the deposit was matched.
  const shorts = ((await loadDepositShortfall(userId, txnId))?.orders ?? []).map(x => ({ orderId: x.orderId, short: x.shortCents }));
  if (shorts.length === 0) throw new HttpError(409, 'this deposit has no shortfall');
  await prisma.$transaction([
    prisma.bankMatch.deleteMany({ where: { userId, txnId, kind: 'payout_shortfall' } }),
    prisma.bankMatch.createMany({ data: shorts.map(x => ({ userId, txnId, kind: 'payout_shortfall', refId: x.orderId, amountCents: x.short, note: `shortfall:${choice}`, matchedBy: 'user' })) }),
  ]);
}

/**
 * Mark several open rows Personal at once (mixed accounts: most rows on a card can be personal). Rows already linked
 * are skipped. One matching and posting run at the end.
 */
export async function markPersonal(userId: number, txnIds: number[]) {
  return exclusive(userId, async () => {
    const rows = await prisma.bankTransaction.findMany({ where: { userId, id: { in: txnIds }, matchStatus: { in: ['unmatched', 'suggested'] } } });
    for (const r of rows) await writeLinks(r.id, userId, [{ txnId: r.id, kind: 'personal', refId: 0, amountCents: Math.abs(r.amountCents) }], 'matched');
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return { ok: true, marked: rows.length, skipped: txnIds.length - rows.length };
  });
}

/**
 * A blocked order's bank links follow its Darkbloom mark. Marked: its Personal links (refId = the order) become Darkbloom
 * cost links, so the owner draw is replaced, not added to. Unmarked: they go back to Personal (a non-blocked order's
 * Darkbloom links are released back to unmatched instead). Links of any other kind, and Personal links with no order
 * (refId 0, made by hand), are never touched. Then the books are reconciled once.
 */
export async function reclassOrderLinks(userId: number, orderId: number, to: 'darkbloom_cost' | 'personal'): Promise<{ moved: number }> {
  return exclusive(userId, async () => {
    const from = to === 'darkbloom_cost' ? 'personal' : 'darkbloom_cost';
    const links = await prisma.bankMatch.findMany({ where: { userId, kind: from, refId: orderId } });
    // Unmarked: a cancelled Darkbloom purchase's refund link (it posts the reversal of the cost) goes back to unmatched too.
    const refunds = to === 'personal' ? await prisma.bankMatch.findMany({ where: { userId, kind: 'darkbloom_cost_refund', refId: orderId } }) : [];
    if (refunds.length) {
      await prisma.bankMatch.deleteMany({ where: { id: { in: refunds.map(l => l.id) } } });
      for (const id of new Set(refunds.map(l => l.txnId))) {
        if (!(await prisma.bankMatch.count({ where: { txnId: id } }))) await prisma.bankTransaction.update({ where: { id }, data: { matchStatus: 'unmatched', suggestion: null } });
      }
    }
    if (!links.length) {
      if (refunds.length) { await runMatchingInner(userId); await postAfterChange(userId); }
      return { moved: 0 };
    }
    const order = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { orderNumber: true, blockedAddressPattern: true } });
    const label = order?.orderNumber ?? `#${orderId}`;
    if (to === 'personal' && order?.blockedAddressPattern == null) {
      await prisma.bankMatch.deleteMany({ where: { id: { in: links.map(l => l.id) } } });
      for (const id of new Set(links.map(l => l.txnId))) {
        if (!(await prisma.bankMatch.count({ where: { txnId: id } }))) await prisma.bankTransaction.update({ where: { id }, data: { matchStatus: 'unmatched', suggestion: null } });
      }
    } else {
      await prisma.$transaction(links.map(l => prisma.bankMatch.update({
        where: { id: l.id },
        data: { kind: to, note: to === 'personal' ? `Blocked order ${label}` : 'Darkbloom purchase' },
      })));
    }
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return { moved: links.length };
  });
}

/**
 * Link an open debit to one of the orders suggested for it as a Darkbloom cost. markRowPurchase
 * (lib/darkbloomPurchaseService.ts) calls this, then marks the order, which pushes it to bloom-ledger. An order assigned
 * to a group is a resale and a cancelled one has no cost: both are refused before anything is written.
 */
export async function linkDarkbloomOrder(userId: number, txnId: number, orderId: number): Promise<void> {
  return exclusive(userId, async () => {
    const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, userId }, include: { account: { select: { id: true, creditCardId: true, ledgerAccountId: true } } } });
    if (!t) throw new HttpError(404, 'not found');
    if (t.matchStatus !== 'unmatched' && t.matchStatus !== 'suggested') throw new HttpError(409, 'this transaction is already linked; undo it first');
    let s: { kind?: string; orderIds?: unknown } | null = null;
    try { s = t.suggestion ? JSON.parse(t.suggestion) : null; } catch { s = null; }
    const suggested = s && ['order', 'personal_order', 'darkbloom_cost'].includes(s.kind ?? '') && Array.isArray(s.orderIds) ? s.orderIds : [];
    if (!suggested.includes(orderId)) throw new HttpError(400, 'choose one of the suggested orders');
    const why = moveRefusal('darkbloom_cost', t.amountCents, isMapped(t.account));
    if (why) throw new HttpError(why.status, why.error);
    const o = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { buyerId: true, cancelled: true } });
    if (!o) throw new HttpError(404, 'order not found');
    if (o.buyerId != null) throw new HttpError(409, 'that order is assigned to a group, so it is a resale, not a Darkbloom purchase');
    if (o.cancelled) throw new HttpError(409, 'that order is cancelled');
    await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'darkbloom_cost', refId: orderId, amountCents: Math.abs(t.amountCents), note: 'Darkbloom purchase' }], 'matched');
    await postAfterChange(userId);
  });
}

/** An order can be paid by several charges; refuse only once the linked charges already cover it. */
async function assertOrderOpen(userId: number, orderId: number) {
  const o = await prisma.order.findFirst({ where: { id: orderId, userId } });
  if (!o) throw new HttpError(404, 'order not found');
  const g = await prisma.bankMatch.aggregate({ where: { userId, kind: 'order_charge', refId: orderId }, _sum: { amountCents: true } });
  const linked = g._sum.amountCents ?? 0;
  const mo = { id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: '', cardId: o.cardId, cost: o.cost, shippingCost: o.shippingCost, insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: o.cancelled, linkedCents: linked };
  if (linked > 0 && orderCovered(mo)) throw new HttpError(409, `that order is already paid in full by linked charges (${linked} of ${expectedChargeCents(mo).min} cents)`);
}

/** The user's order by id, or by its order number when exactly one order has it. */
async function findOrder(userId: number, act: { orderId?: number; orderNumber?: string }) {
  if (act.orderId != null) {
    const o = await prisma.order.findFirst({ where: { id: act.orderId, userId } });
    if (!o) throw new HttpError(404, 'order not found');
    return o;
  }
  const num = act.orderNumber?.trim();
  if (!num) throw new HttpError(400, 'give an order number or #id');
  const os = await prisma.order.findMany({ where: { userId, orderNumber: num }, take: 2 });
  if (os.length === 0) {
    // A bare number no order carries is taken as the order's id (#id), as people type it from the orders list.
    const byId = /^\d{1,9}$/.test(num) ? await prisma.order.findFirst({ where: { id: Number(num), userId } }) : null;
    if (byId) return byId;
    throw new HttpError(404, `no order has the number ${num}`);
  }
  if (os.length > 1) throw new HttpError(409, `several orders have the number ${num}; use #id`);
  return os[0];
}

const refundLeft = async (userId: number, r: { id: number; refundAmount: number | null }) => {
  const g = await prisma.bankMatch.aggregate({ where: { userId, kind: 'order_refund', refId: r.id }, _sum: { amountCents: true } });
  return r.refundAmount == null ? null : cents(r.refundAmount) - (g._sum.amountCents ?? 0); // null: amount not entered yet
};

type SaleOrder = { id: number; cancelled: boolean; salePrice: number | null; bgPaidAmount: number | null; bgExpectedPayout: number | null; bfmrStatus: string | null; platform: string; paidBy?: string | null };

/** Why a credit cannot mark this unpaid sale paid, or null. A group's sync marks its own orders paid; a gift card order has its own rules. */
export function saleMarkRefusal(o: SaleOrder, giftCards: number): string | null {
  if (o.cancelled) return 'that order is cancelled';
  if (o.salePrice == null || o.salePrice <= 0) return 'that order has no sale price; enter it on the order first';
  if (o.paidBy) return null; // a person pays this one: their credit marks it paid
  if (o.bfmrStatus != null || o.bgExpectedPayout != null) return "that order's group marks it paid; link the deposit once it shows as paid";
  if (isGiftCardOrder({ platform: o.platform, giftCards: new Array(giftCards) })) return 'a gift card order is marked paid on the order';
  return null;
}

/**
 * A credit linked by hand to an order with no return: the sale's payment. An order already waiting for a deposit takes it as
 * a payout link. A sale nobody has marked paid (a direct sale) is marked paid at its sale price on the row's day, then linked;
 * if the link is refused the order is put back as it was.
 */
async function linkSalePayment(userId: number, t: Parameters<typeof linkDeposit>[1] & { postedDate: string }, o: SaleOrder, by = 'user') {
  const { all } = await loadPayoutOrders(userId);
  const waiting = all.find(p => p.orderId === o.id);
  if (waiting) {
    if (waiting.openCents <= 0) throw new HttpError(409, "that order's payment is already linked to a deposit");
    await linkDeposit(userId, t, [o.id], by);
    return;
  }
  if (o.bgPaidAmount != null) throw new HttpError(409, 'that order is marked paid but is not waiting for a deposit');
  const why = saleMarkRefusal(o, await prisma.giftCard.count({ where: { orderId: o.id } }));
  if (why) throw new HttpError(409, why);
  await prisma.order.update({ where: { id: o.id }, data: { bgPaidAmount: o.salePrice, bgPaidAt: new Date(`${t.postedDate}T12:00:00Z`) } });
  try {
    await linkDeposit(userId, t, [o.id], by);
  } catch (e) {
    await prisma.order.update({ where: { id: o.id }, data: { bgPaidAmount: null, bgPaidAt: null } });
    throw e;
  }
}

/** For a credit linked to an order: the order's return with room for it, preferring one where it is exactly what is left. */
async function pickReturn(userId: number, orderId: number, cents: number) {
  const rs = await prisma.orderReturn.findMany({ where: { orderId, order: { userId } }, orderBy: { id: 'asc' } });
  if (rs.length === 0) throw new HttpError(409, 'that order has no return; add the return on the order first');
  const room: { id: number; left: number | null }[] = [];
  for (const r of rs) {
    const left = await refundLeft(userId, r);
    if (left == null || left >= cents) room.push({ id: r.id, left });
  }
  const exact = room.filter(r => r.left === cents);
  if (exact.length === 1) return exact[0].id;
  if (room.length === 1) return room[0].id;
  if (room.length === 0) throw new HttpError(409, "that's more than what is left of that order's refunds");
  throw new HttpError(409, 'that order has several returns this could belong to; link it as r#<return id>');
}

/** A refund can arrive in parts; refuse a credit that would take the return past its refund amount. */
const CANCEL_CHARGE_KINDS = ['order_charge', 'darkbloom_cost'];
const CANCEL_REFUND_KINDS = ['order_cancel_refund', 'darkbloom_cost_refund'];
/** A cancelled order's credits (refund links) never exceed its linked charges: refuse a link that would. */
async function assertCancelRefundRoom(userId: number, orderId: number, cents: number) {
  const sum = async (kinds: string[]) => (await prisma.bankMatch.aggregate({ where: { userId, refId: orderId, kind: { in: kinds } }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
  // An old order_refund link points at a return of the order: it counts as credited too.
  const retIds = [...(await returnOrderIds(userId, [orderId])).keys()];
  const legacy = retIds.length ? (await prisma.bankMatch.aggregate({ where: { userId, kind: 'order_refund', refId: { in: retIds } }, _sum: { amountCents: true } }))._sum.amountCents ?? 0 : 0;
  const [charged, credited] = [await sum(CANCEL_CHARGE_KINDS), (await sum(CANCEL_REFUND_KINDS)) + legacy];
  if (credited + cents > charged) throw new HttpError(409, `that is more than what is left to refund on that cancelled order (${Math.max(charged - credited, 0)} cents)`);
}

async function assertReturnRoom(userId: number, returnId: number, cents: number, pending?: Map<number, number>) {
  const r = await prisma.orderReturn.findFirst({ where: { id: returnId, order: { userId } } });
  if (!r) throw new HttpError(404, 'return not found');
  const left = await refundLeft(userId, r);
  if (left != null && cents > left) throw new HttpError(409, `that's more than what is left of the refund (${Math.max(left, 0)} cents)`);
  // A cancelled order's refunds, of either kind, never exceed what was charged to it.
  const o = await prisma.order.findFirst({ where: { id: r.orderId, userId }, select: { cancelled: true } });
  if (o?.cancelled && await prisma.bankMatch.count({ where: { userId, refId: r.orderId, kind: { in: CANCEL_CHARGE_KINDS } } })) await assertCancelRefundRoom(userId, r.orderId, cents + (pending?.get(r.orderId) ?? 0));
  pending?.set(r.orderId, (pending.get(r.orderId) ?? 0) + cents); // the other parts of the same write count against the same order
}

/** Replace a row's links in one transaction and keep its status in step. Link sums must equal the row's amount. */
export async function writeLinks(txnId: number, userId: number, links: Link[], status: 'matched' | 'ignored', note?: string, matchedBy = 'user', multiOrder = false) {
  const byTxn = new Map<number, Link[]>();
  for (const l of links) (byTxn.get(l.txnId) ?? byTxn.set(l.txnId, []).get(l.txnId)!).push(l);
  const rows = await prisma.bankTransaction.findMany({ where: { userId, id: { in: [...byTxn.keys()] } }, select: { id: true, amountCents: true } });
  for (const r of rows) {
    if (!multiOrder && byTxn.get(r.id)!.filter(l => l.kind === 'order_charge').length > 1) throw new HttpError(400, 'a charge pays one order');
    const sum = byTxn.get(r.id)!.reduce((x, l) => x + l.amountCents, 0);
    if (sum !== Math.abs(r.amountCents)) throw new HttpError(400, `the links add up to ${sum} cents but the transaction is ${Math.abs(r.amountCents)}`);
  }
  void txnId;
  await prisma.$transaction([
    // the links always cover the whole row, so a plain Personal mark it still has is replaced
    prisma.bankMatch.deleteMany({ where: { userId, txnId: { in: rows.map(r => r.id) }, kind: 'personal', refId: 0 } }),
    ...links.map(l => prisma.bankMatch.create({ data: { userId, txnId: l.txnId, kind: l.kind, refId: l.refId, amountCents: l.amountCents, note: l.note ?? note ?? null, matchedBy } })),
    ...rows.map(r => prisma.bankTransaction.update({ where: { id: r.id }, data: { matchStatus: status, suggestion: null } })),
  ]);
}

/**
 * A charge of a cancelled order cannot be undone while that would leave its refund links with less charged than refunded: undo the refund first
 * (like the room check on linking). Refusing keeps the refund's postings (the Darkbloom reversal, the pre-go-live opening pair) from being orphaned.
 * Checked before the ledger entry is released, so a refusal undoes nothing.
 */
async function assertNoDependentRefund(userId: number, txnId: number) {
  const mine = await prisma.bankMatch.findMany({ where: { userId, txnId, kind: { in: CANCEL_CHARGE_KINDS } } });
  for (const orderId of new Set(mine.map(l => l.refId))) {
    const sum = async (kinds: string[], exclude?: number) => (await prisma.bankMatch.aggregate({ where: { userId, refId: orderId, kind: { in: kinds }, ...(exclude != null ? { txnId: { not: exclude } } : {}) }, _sum: { amountCents: true } }))._sum.amountCents ?? 0;
    const credited = await sum(CANCEL_REFUND_KINDS);
    if (credited > 0 && credited > await sum(CANCEL_CHARGE_KINDS, txnId)) throw new HttpError(409, 'this charge has a refund linked on its cancelled order; undo the refund first');
  }
}

/** Open credits on the card (any of its accounts) that could be the card side of debit `txnId` paid to card accounts `cardAccountIds`. */
async function cardSideRows(userId: number, txnId: number, cardAccountIds: number[]): Promise<number[]> {
  const d = await prisma.bankTransaction.findFirst({ where: { userId, id: txnId }, select: { postedDate: true, amountCents: true } });
  if (!d) return [];
  const cardIds = (await prisma.bankAccount.findMany({ where: { userId, id: { in: cardAccountIds } }, select: { creditCardId: true } })).flatMap(a => a.creditCardId != null ? [a.creditCardId] : []);
  const accts = (await prisma.bankAccount.findMany({ where: { userId, OR: [{ id: { in: cardAccountIds } }, { creditCardId: { in: cardIds } }] }, select: { id: true } })).map(a => a.id);
  const credits = await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: { in: accts }, amountCents: Math.abs(d.amountCents), matchStatus: { in: ['unmatched', 'suggested'] } }, select: { id: true, postedDate: true, description: true } });
  // Only a credit whose text says payment can be this payment's card side: a refund of the same amount is not involved.
  return credits.filter(c => Math.abs(dayDiff(c.postedDate, d.postedDate)) <= TRANSFER_DAYS && saysPayment(c.description)).map(c => c.id);
}

/**
 * Undo: delete the row's links and those of its partner (transfer / pair), back to unmatched. Charges for one order undo
 * one at a time: the order is then paid in part again and the rest is offered to other charges.
 */
async function resetLinks(userId: number, txnId: number): Promise<boolean> {
  const mine = await prisma.bankMatch.findMany({ where: { userId, txnId } });
  const costIds = mine.filter(l => l.kind === 'cost').map(l => l.refId);
  const affected = new Set<number>([txnId]);
  for (const l of mine) {
    if (l.kind === 'transfer' || l.kind === 'reversal_pair') affected.add(l.refId);
  }
  const ids = [...affected];
  // Undoing a rule or auto match must stick: the rows are kept out of the rules until the user links them again. So must
  // undoing any link between a bank row and a card row (a card payment), by hand or not: the card-payment step never relinks it.
  const byRule = await prisma.bankMatch.count({ where: { userId, txnId: { in: ids }, OR: [{ matchedBy: { startsWith: 'rule:' } }, { matchedBy: { startsWith: 'auto:' } }] } });
  // A card payment is a transfer link between a bank row and a card row, or a card_payment link (refId: the card's account).
  const partners = mine.filter(l => l.kind === 'transfer').map(l => l.refId);
  const onCard = partners.length ? new Map((await prisma.bankTransaction.findMany({ where: { userId, id: { in: [txnId, ...partners] } }, select: { id: true, account: { select: { creditCardId: true } } } })).map(r => [r.id, r.account.creditCardId != null])) : new Map<number, boolean>();
  const cardLinks = mine.filter(l => l.kind === 'card_payment');
  const cardPay = cardLinks.length > 0 || partners.some(id => onCard.has(id) && onCard.has(txnId) && onCard.get(id) !== onCard.get(txnId));
  // A card_payment link has no partner row, but the card's own credit for it may be there (open, same card, same amount, within
  // TRANSFER_DAYS): it is kept out of the auto steps as well, so the pair is only offered.
  const cardSide = cardLinks.length ? await cardSideRows(userId, txnId, cardLinks.map(l => l.refId)) : [];
  await prisma.$transaction([
    prisma.bankMatch.deleteMany({ where: { userId, txnId: { in: ids } } }),
    prisma.bankTransaction.updateMany({ where: { userId, id: { in: ids } }, data: { matchStatus: 'unmatched', suggestion: null, matchedOrderId: null, matchedTxnId: null, ...(byRule > 0 || cardPay ? { noRule: true } : {}) } }),
    ...(cardSide.length ? [prisma.bankTransaction.updateMany({ where: { userId, id: { in: cardSide } }, data: { noRule: true } })] : []),
    // A cost entry made from this row goes with the link (voided, so its entry is reversed), or undo then re-doing would count it twice.
    ...(costIds.length ? [prisma.costEntry.updateMany({ where: { userId, id: { in: costIds }, voidedAt: null }, data: { voidedAt: new Date() } })] : []),
  ]);
  return costIds.length > 0;
}

/** Link a credit to the cashback receivables of one option: one link per order, the note says which receivable it clears. */
async function writeCashbackLinks(txnId: number, userId: number, opt: CashbackOption, abs: number, by: string) {
  const links = opt.units.map(u => ({
    txnId, kind: 'cashback', refId: u.orderId, amountCents: u.cents,
    note: u.portal ? cashbackNote({ portal: true }) : cashbackNote({ cb: u.cb, ax: u.ax }),
  }));
  if (links.reduce((x, l) => x + l.amountCents, 0) !== abs) throw new HttpError(409, 'that suggestion no longer fits this credit');
  await writeLinks(txnId, userId, links, 'matched', undefined, by);
}

// ---- cost entries from bank rows ----

/** Link a row to the cost just made from it. If the link fails, delete the cost, or the next run would make a second one. */
async function linkCost(userId: number, txnId: number, costId: number, abs: number, by: string) {
  try {
    await writeLinks(txnId, userId, [{ txnId, kind: 'cost', refId: costId, amountCents: abs }], 'matched', undefined, by);
  } catch (e) {
    await prisma.costEntry.deleteMany({ where: { userId, id: costId } }).catch(() => undefined);
    throw e;
  }
}

/**
 * A cost entry for a debit on a mapped account, paid from that account's ledger account (a card posts to its card account).
 * The caller links the row as `cost`; the cost posts the expense, the bank row posts nothing.
 */
async function createCostFromRow(userId: number, txnId: number, o: { amountCents?: number; category: string; business?: string; vendor?: string; purpose?: string; businessPct?: number }) {
  const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, userId }, include: { account: { select: { creditCardId: true, ledgerAccountId: true } } } });
  if (!t) throw new HttpError(404, 'not found');
  if (t.amountCents >= 0) throw new HttpError(400, 'a cost entry comes from a debit');
  if (!COST_CATEGORIES.includes(o.category)) throw new HttpError(400, 'unknown category');
  const pct = o.businessPct ?? 100;
  if (!Number.isInteger(pct) || pct < 0 || pct > 100) throw new HttpError(400, 'businessPct must be 0-100');
  let paidFromAccountId = t.account.ledgerAccountId;
  if (t.account.creditCardId != null) paidFromAccountId = (await new PrismaStore().resolveAccount(userId, `card:${t.account.creditCardId}`)).id;
  if (paidFromAccountId == null) throw new HttpError(409, 'this account is not in your books, so a cost has nothing to be paid from; map the account first');
  const row = await prisma.costEntry.create({
    data: {
      userId, business: o.business === 'shared' || o.business === 'darkbloom' ? o.business : 'resell', date: t.postedDate, amountCents: o.amountCents ?? Math.abs(t.amountCents), category: o.category,
      businessPct: pct, paidFromAccountId, vendor: (o.vendor ?? t.description).trim().slice(0, 120) || null, purpose: o.purpose ? o.purpose.slice(0, 200) : null,
      note: `From bank row #${t.id}`,
    },
  });
  await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'create', entity: 'CostEntry', entityId: String(row.id), after: JSON.stringify({ ...row, fromBankRow: t.id }) } });
  return row;
}

// ---- rules ----

const RULE_ACTIONS = ['personal', 'ignore', 'cost', 'cashback_portal', ...MOVE_ACTIONS];
export type RuleBody = {
  bankAccountId?: number | null; pattern?: string; isRegex?: boolean; sign?: string; minCents?: number | null; maxCents?: number | null;
  action?: string; costCategory?: string | null; business?: string | null; enabled?: boolean;
};

export async function listRules(userId: number) {
  return prisma.matchRule.findMany({ where: { userId }, orderBy: { id: 'asc' } });
}

async function checkRule(userId: number, r: Required<Pick<RuleBody, 'pattern' | 'isRegex' | 'sign' | 'action'>> & RuleBody) {
  const pattern = r.pattern.trim();
  if (!pattern || pattern.length > 200) throw new HttpError(400, 'the pattern must be 1-200 characters');
  if (r.isRegex) { try { new RegExp(pattern, 'i'); } catch { throw new HttpError(400, 'that is not a valid regular expression'); } }
  if (!['debit', 'credit', 'any'].includes(r.sign)) throw new HttpError(400, 'sign must be debit, credit or any');
  for (const v of [r.minCents, r.maxCents]) if (v != null && (!Number.isInteger(v) || v < 0)) throw new HttpError(400, 'min and max are whole cents, 0 or more');
  if (r.minCents != null && r.maxCents != null && r.minCents > r.maxCents) throw new HttpError(400, 'min is more than max');
  if (r.bankAccountId != null && !(await prisma.bankAccount.findFirst({ where: { id: r.bankAccountId, userId } }))) throw new HttpError(400, 'unknown account');
  if (r.action.startsWith('transfer_to:')) {
    const target = Number(r.action.slice('transfer_to:'.length));
    if (!Number.isInteger(target) || !(await prisma.bankAccount.findFirst({ where: { id: target, userId } }))) throw new HttpError(400, 'transfer target is not one of your accounts');
  } else if (!RULE_ACTIONS.includes(r.action)) throw new HttpError(400, 'unknown action');
  if (r.action === 'cost' && !COST_CATEGORIES.includes(r.costCategory ?? '')) throw new HttpError(400, 'a cost rule needs a category');
  if (r.business != null && !['resell', 'darkbloom', 'shared'].includes(r.business)) throw new HttpError(400, 'business must be resell, darkbloom or shared');
  return pattern;
}

export function createRule(userId: number, b: RuleBody) {
  return exclusive(userId, async () => {
    const full = { ...b, pattern: b.pattern ?? '', isRegex: b.isRegex === true, sign: b.sign ?? 'any', action: b.action ?? '' };
    const pattern = await checkRule(userId, full);
    const row = await prisma.matchRule.create({
      data: {
        userId, pattern, isRegex: full.isRegex, sign: full.sign, action: full.action, bankAccountId: b.bankAccountId ?? null, minCents: b.minCents ?? null,
        maxCents: b.maxCents ?? null, costCategory: full.action === 'cost' ? b.costCategory ?? null : null, business: b.business ?? null, enabled: b.enabled !== false,
      },
    });
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return row;
  });
}

export function updateRule(userId: number, id: number, b: RuleBody) {
  return exclusive(userId, async () => {
    const cur = await prisma.matchRule.findFirst({ where: { id, userId } });
    if (!cur) throw new HttpError(404, 'not found');
    const next = { ...cur, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) } as typeof cur;
    const pattern = await checkRule(userId, next);
    const row = await prisma.matchRule.update({
      where: { id },
      data: {
        pattern, isRegex: next.isRegex, sign: next.sign, action: next.action, bankAccountId: next.bankAccountId, minCents: next.minCents, maxCents: next.maxCents,
        costCategory: next.action === 'cost' ? next.costCategory : null, business: next.business, enabled: next.enabled,
      },
    });
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return row;
  });
}

export function deleteRule(userId: number, id: number) {
  return exclusive(userId, async () => {
    const r = await prisma.matchRule.deleteMany({ where: { id, userId } });
    if (r.count === 0) throw new HttpError(404, 'not found');
    return { ok: true };
  });
}

// ---- merchants review ----

const REVIEWED_KEY = 'books.reviewedMerchants';
async function readReviewed(userId: number): Promise<string[]> {
  try { const v = JSON.parse((await getSetting(userId, REVIEWED_KEY))?.value ?? '[]'); return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : []; } catch { return []; }
}

/** Open (unmatched or suggested) debits grouped by merchant, largest total first. Merchants marked "resell, keep" are left out unless `withKept`; each group says `kept`. */
export async function listMerchants(userId: number, withKept = false) {
  const [rows, accts, rules, reviewed, cards] = await Promise.all([
    prisma.bankTransaction.findMany({ where: { userId, matchStatus: { in: ['unmatched', 'suggested'] }, amountCents: { lt: 0 }, account: { hidden: false } }, select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, description: true } }),
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, last4: true, creditCardId: true, ledgerAccountId: true } }),
    prisma.matchRule.findMany({ where: { userId, enabled: true }, orderBy: { id: 'asc' } }),
    readReviewed(userId),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true } }),
  ]);
  const label = labeller(cards);
  const kept = new Set(reviewed);
  const groups = groupMerchants(
    rows.map(r => ({ id: r.id, accountId: r.bankAccountId, postedDate: r.postedDate, amountCents: r.amountCents, description: r.description })),
    accts.map(a => ({ id: a.id, name: label(a), mapped: isMapped(a) })),
    rules,
  ).map(g => ({ ...g, kept: kept.has(g.key) }));
  return { groups: withKept ? groups : groups.filter(g => !g.kept) };
}

/** Mark a merchant "resell, keep" (it leaves the review list) or put it back. */
export function setMerchantKept(userId: number, key: string, keep: boolean) {
  return exclusive(userId, async () => {
    const k = key.trim().toLowerCase();
    if (!k || k.length > 100) throw new HttpError(400, 'the merchant key must be 1-100 characters');
    const cur = (await readReviewed(userId)).filter(x => x !== k);
    if (keep) cur.push(k);
    await upsertSetting(userId, REVIEWED_KEY, JSON.stringify(cur.slice(-2000)));
    return { ok: true, kept: keep };
  });
}

/** Ignore the open rows among txnIds. Rows on an account that is in the books are refused (all of them, nothing is written). */
export async function ignoreMany(userId: number, txnIds: number[]) {
  return exclusive(userId, async () => {
    const rows = await prisma.bankTransaction.findMany({ where: { userId, id: { in: txnIds }, matchStatus: { in: ['unmatched', 'suggested'] } }, include: { account: { select: { id: true, creditCardId: true, ledgerAccountId: true } } } });
    if (rows.some(r => isMapped(r.account))) throw new HttpError(409, 'some of these rows are on an account in your books, so ignoring them would hide real money; use Personal');
    for (const r of rows) await writeLinks(r.id, userId, [{ txnId: r.id, kind: 'ignore', refId: 0, amountCents: Math.abs(r.amountCents) }], 'ignored');
    await runMatchingInner(userId);
    await postAfterChange(userId);
    return { ok: true, marked: rows.length, skipped: txnIds.length - rows.length };
  });
}

// ---- transaction list filter ----

/**
 * Where clause for the Transactions list. hidePersonal drops rows linked as Personal, so personal spending stays
 * out of the way without being deleted (it still posts as an owner draw when bank posting is on). hidePending drops rows
 * the bank has not settled yet.
 */
export function txnListWhere(userId: number, f: { accountId?: number | null; status?: string | null; hidePersonal?: boolean; hidePending?: boolean }) {
  return {
    userId,
    account: { hidden: false },
    ...(f.accountId ? { bankAccountId: f.accountId } : {}),
    // 'unmatched' is the open list: a suggested row is still open, and the row's status says which it is.
    ...(f.status ? { matchStatus: f.status === 'unmatched' ? { in: ['unmatched', 'suggested'] } : f.status } : {}),
    ...(f.hidePersonal ? { links: { none: { kind: 'personal' } } } : {}),
    ...(f.hidePending ? { pending: false } : {}),
  };
}

// ---- learned payer names (Payers tab) ----

export const listPayees = (userId: number) => listAliases(userId);

/** Tie a payer name (from a deposit's description) to a buyer, or to none; the open deposits are re-suggested with it. */
export function setPayee(userId: number, description: string, buyerId: number | null) {
  return exclusive(userId, async () => {
    if (buyerId != null && !(await prisma.buyer.findUnique({ where: { id: buyerId } }))) throw new HttpError(400, 'no such buyer');
    const token = await setAlias(userId, description, buyerId);
    if (!token) throw new HttpError(400, 'no payer name in that description (too short, or a generic channel like Zelle)');
    await runMatchingInner(userId);
    return { ok: true, token };
  });
}

/** Forget a learned payer name; the open deposits are re-suggested without it. */
export function deletePayee(userId: number, id: number) {
  return exclusive(userId, async () => {
    const r = await prisma.payeeAlias.deleteMany({ where: { id, userId } });
    if (r.count === 0) throw new HttpError(404, 'not found');
    await runMatchingInner(userId);
    return { ok: true };
  });
}

// ---- statement balances ----

export async function setManualBalance(userId: number, accountId: number, date: string, balanceCents: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
  if (!Number.isInteger(balanceCents)) throw new HttpError(400, 'balance must be whole cents');
  const acct = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
  if (!acct) throw new HttpError(404, 'not found');
  await prisma.statementBalance.upsert({
    where: { bankAccountId_date_source: { bankAccountId: accountId, date, source: 'manual' } },
    create: { bankAccountId: accountId, date, balanceCents, source: 'manual' },
    update: { balanceCents },
  });
  return { ok: true };
}

export async function deleteManualBalance(userId: number, accountId: number, date: string) {
  const acct = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
  if (!acct) throw new HttpError(404, 'not found');
  await prisma.statementBalance.deleteMany({ where: { bankAccountId: accountId, date, source: 'manual' } });
  return { ok: true };
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/** What an act.* problem probably left out of one account: last clean balance, newest row held, and the estimated gap. */
async function missingDetail(userId: number, providerAccountId: string, firstSeenAt: string | undefined) {
  const a = await prisma.bankAccount.findFirst({ where: { userId, providerAccountId }, select: { id: true, balanceCents: true, balanceDate: true } });
  if (!a) return null;
  const sinceDay = firstSeenAt ? laDay(new Date(firstSeenAt)) : null;
  const base = sinceDay ? await prisma.statementBalance.findFirst({ where: { bankAccountId: a.id, source: 'simplefin', date: { lt: sinceDay } }, orderBy: { date: 'desc' } }) : null;
  const newest = await prisma.bankTransaction.findFirst({ where: { bankAccountId: a.id, pending: false }, orderBy: { postedDate: 'desc' }, select: { postedDate: true } });
  const rows = base ? await prisma.bankTransaction.findMany({ where: { bankAccountId: a.id, pending: false, postedDate: { gt: base.date } }, select: { postedDate: true, amountCents: true, pending: true } }) : [];
  const est = unaccountedSince(base ? { balanceCents: base.balanceCents, date: base.date } : null, a, rows);
  return { lastCleanBalanceDate: base?.date ?? null, newestPostedDate: newest?.postedDate ?? null, balanceDate: a.balanceDate, unaccountedCents: est?.cents ?? null, unaccountedSince: est?.since ?? null };
}

/** What the UI shows about the connection. Never includes the Access URL: only its scheme and host, as the bridge link. */
export async function connectionStatus(userId: number) {
  const c = await prisma.bankConnection.findFirst({ where: { userId, provider: 'simplefin' }, select: { id: true, lastSyncAt: true, lastError: true, lastErrors: true, accessUrlEnc: true } });
  const errors = parseErrors(c?.lastErrors ?? null);
  const history = c ? parseHistory((await getSetting(userId, ERROR_HISTORY_KEY))?.value) : [];
  const now = new Date();
  const cutoff = now.getTime() - HISTORY_DAYS * 86_400_000;
  const recent = history.filter(h => h.clearedAt != null && new Date(h.clearedAt).getTime() >= cutoff);
  let bridge = bridgeOrigin(null);
  const accounts = c && (errors.length || recent.length) ? await prisma.bankAccount.findMany({ where: { userId, connectionId: c.id }, select: { providerAccountId: true, name: true, last4: true, orgName: true } }) : [];
  if (c && errors.length) { try { bridge = bridgeOrigin(decryptRequired(c.accessUrlEnc)); } catch { /* no key or unreadable: public bridge */ } }
  const withHelp = [];
  for (const e of errors) {
    const detail = e.code.startsWith('act.') && e.accountId ? await missingDetail(userId, e.accountId, e.firstSeenAt) : null;
    withHelp.push({ ...e, help: feedErrorHelp(e, accounts, bridge, now), detail });
  }
  const dayOf = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : laDay(d); };
  const recentOut = [...recent].sort((a, b) => b.clearedAt!.localeCompare(a.clearedAt!)).map(h => {
    const help = feedErrorHelp({ code: h.code, msg: '', connId: h.connId, accountId: h.accountId, connName: h.connName, firstSeenAt: h.firstSeenAt }, accounts, bridge, now);
    return { code: h.code, who: help.who, meaning: help.meaning, from: dayOf(h.firstSeenAt), to: dayOf(h.clearedAt!) };
  });
  return {
    encryptionConfigured: hasEncryptionKey(),
    connection: c ? { id: c.id, lastSyncAt: c.lastSyncAt, lastError: c.lastError, errors: withHelp, recent: recentOut } : null,
  };
}

// ---- closed accounts ----

/**
 * Mark an account closed on a day, or reopen it (null). Refused when the day is before the last posted row. History, links and
 * postings stay, also once the bank drops the account from the login. Closing first takes what the bank still has (the last rows and
 * balance), and the account's card closes and reopens with it.
 */
export async function setAccountClosed(userId: number, accountId: number, closedOn: string | null) {
  if (closedOn !== null) await syncSimpleFin(userId, { manual: true }).catch(() => {}); // no feed, a feed that is down, or read minutes ago: close with what is stored
  return exclusive(userId, async () => {
    const a = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
    if (!a) throw new HttpError(404, 'not found');
    if (closedOn !== null) {
      const last = await prisma.bankTransaction.findFirst({ where: { bankAccountId: a.id, pending: false }, orderBy: { postedDate: 'desc' }, select: { postedDate: true } });
      const refusal = closedOnRefusal(closedOn, last?.postedDate ?? null);
      if (refusal) throw new HttpError(400, refusal);
    }
    await prisma.bankAccount.update({ where: { id: a.id }, data: { closedOn } });
    if (a.creditCardId != null) {
      const open = await prisma.bankAccount.count({ where: { userId, creditCardId: a.creditCardId, closedOn: null } });
      await prisma.creditCard.updateMany({ where: { id: a.creditCardId, userId }, data: { retiredAt: open ? null : new Date() } });
    }
    // Reopening puts the rows that were held out back in play; closing moves the cutoff.
    await runMatchingInner(userId);
    const kept = await prisma.bankTransaction.aggregate({ where: { bankAccountId: a.id }, _count: true, _min: { postedDate: true }, _max: { postedDate: true } });
    return { ok: true, kept: kept._count, from: kept._min.postedDate, to: kept._max.postedDate };
  });
}

/** Close or reopen a card, with every bank account tied to it. A card the bank feed never had just leaves the lists. Its orders keep it. */
export async function setCardClosed(userId: number, cardId: number, closed: boolean) {
  const card = await prisma.creditCard.findFirst({ where: { id: cardId, userId } });
  if (!card) throw new HttpError(404, 'not found');
  for (const a of await prisma.bankAccount.findMany({ where: { userId, creditCardId: cardId, closedOn: closed ? null : { not: null } } })) {
    // After the last read (setAccountClosed's own is then skipped as just done), so a row that came in with it cannot be after the day.
    if (closed) await syncSimpleFin(userId, { manual: true }).catch(() => {});
    const last = (await prisma.bankTransaction.aggregate({ where: { bankAccountId: a.id, pending: false }, _max: { postedDate: true } }))._max.postedDate ?? '', today = laDay(new Date());
    await setAccountClosed(userId, a.id, closed ? (last > today ? last : today) : null);
  }
  await prisma.creditCard.updateMany({ where: { id: cardId, userId }, data: { retiredAt: closed ? card.retiredAt ?? new Date() : null } });
}

/**
 * Set which business a mapped bank account belongs to (resell | darkbloom | shared). It is stored on the account's ledger account,
 * and decides which interest income account its interest credits post to. Posted interest moves to the right account at once.
 */
export async function businessRefusal(userId: number, ledgerAccountId: number | null, business: string): Promise<HttpError | null> {
  if (ledgerAccountId == null) return new HttpError(409, 'map this account to a ledger account first');
  if (interestBusiness(business) !== business) return new HttpError(400, 'business must be resell, darkbloom or shared');
  const la = await prisma.ledgerAccount.findFirst({ where: { id: ledgerAccountId, userId }, select: { type: true } });
  if (!la) return new HttpError(400, 'unknown ledger account');
  if (la.type !== 'asset') return new HttpError(409, 'business applies only to an asset account (a card or loan has no interest income)');
  return null;
}

/**
 * Change a bank account's links (card, ledger account, last 4, name, hidden) and, optionally, its business, in ONE transaction. The business
 * and the mapping it lands on are checked first, so a refusal writes nothing.
 */
export function updateAccountAndBusiness(userId: number, accountId: number, data: { creditCardId?: number | null; ledgerAccountId?: number | null; last4?: string | null; name?: string; hidden?: boolean; personal?: boolean }, business?: string) {
  return exclusive(userId, async () => {
    const a = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
    if (!a) throw new HttpError(404, 'not found');
    const ledgerId = data.ledgerAccountId !== undefined ? data.ledgerAccountId : a.ledgerAccountId;
    if (business !== undefined) { const r = await businessRefusal(userId, ledgerId, business); if (r) throw r; }
    await prisma.$transaction(async tx => {
      await tx.bankAccount.update({ where: { id: a.id }, data });
      if (business !== undefined && ledgerId != null) await tx.ledgerAccount.update({ where: { id: ledgerId }, data: { business } });
    });
    if (data.personal) await runMatchingInner(userId);
    if (business !== undefined) await postAfterChange(userId); // the interest entries re-post to the right account (the old one is reversed)
    return { ok: true };
  });
}

export function setAccountBusiness(userId: number, accountId: number, business: string) {
  return updateAccountAndBusiness(userId, accountId, {}, business);
}

/** For a closed account: what is left in it (cents) and the message to show, or nulls when it is open, zero or unknown. */
export async function closedLeftover(userId: number, accountId: number) {
  const a = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
  if (!a || !a.closedOn) return { leftoverCents: null as number | null, message: null as string | null };
  const rows = await prisma.bankTransaction.findMany({ where: { bankAccountId: a.id, postedDate: { gt: a.balanceDate ?? '9999-99-99' } }, select: { postedDate: true, amountCents: true, pending: true } });
  const c = leftoverCents(a.balanceCents, a.balanceDate, rows, a.closedOn);
  return { leftoverCents: c, message: leftoverMessage(c) };
}

/**
 * Settle what is left in a closed, mapped account as a write-off: one journal entry (source `closed:<id>`) moves it to
 * Other expenses, and a manual zero balance is recorded at closedOn. A transfer out needs no special path: pair the two rows
 * with the existing transfer link.
 */
export function writeOffClosedBalance(userId: number, accountId: number) {
  return exclusive(userId, async () => {
    const a = await prisma.bankAccount.findFirst({ where: { id: accountId, userId } });
    if (!a || !a.closedOn) throw new HttpError(404, 'not a closed account');
    const ref = accountRef(a);
    if (ref == null) throw new HttpError(409, 'this account is not mapped to a card or ledger account, so there is nothing in the books to write off');
    const { leftoverCents: left } = await closedLeftover(userId, a.id);
    if (left == null || left === 0) throw new HttpError(409, 'nothing is left in this account');
    const lines = [{ account: ref, amountCents: -left, business: 'shared' as const }, { account: 'exp_other', amountCents: left, business: 'shared' as const }];
    const store = new PrismaStore();
    const key = `closed:${a.id}`;
    const live = (await store.livePosted(userId, key)).filter(e => e.sourceKey === key);
    if (live.length) throw new HttpError(409, 'the balance was already written off');
    await postEntry(store, userId, { date: a.closedOn, memo: `Write off the balance left in closed account #${a.id}`, source: 'manual', sourceKey: key, contentHash: key, lines });
    await prisma.statementBalance.upsert({
      where: { bankAccountId_date_source: { bankAccountId: a.id, date: a.closedOn, source: 'manual' } },
      create: { bankAccountId: a.id, date: a.closedOn, balanceCents: 0, source: 'manual' },
      update: { balanceCents: 0 },
    });
    await prisma.bankAccount.update({ where: { id: a.id }, data: { balanceCents: 0, balanceDate: a.closedOn } });
    return { ok: true, writtenOffCents: left };
  });
}

// ---- Darkbloom cost with its own ledger entry (a bank row with no order) ----

export type DarkbloomCostRequest =
  | ({ mode: 'post'; receipt: Buffer | null; postAnyway?: boolean } & CostInput)
  | { mode: 'link'; entryId: number };

export type DarkbloomCostResult = { entryId: number; linked: boolean; receipt: 'uploaded' | 'pending' | 'none'; note: string | null };

/**
 * "Darkbloom cost" on a debit that no order explains: post a cost entry to bloom-ledger (ref resell:bank:<id>[:rN], the
 * row's date and amount), attach the receipt, record the entry on the row and link the row as a Darkbloom cost. Or, with
 * mode 'link', link the row to an entry the ledger already has (nothing is posted). Safe to repeat: a duplicate ref gives
 * the same entry, and a receipt that fails is a note the timer retries.
 */
export async function postDarkbloomCost(userId: number, txnId: number, req: DarkbloomCostRequest, d: LedgerDeps = envDeps()): Promise<DarkbloomCostResult & { candidates?: unknown }> {
  return exclusive(userId, async () => {
    const t = await prisma.bankTransaction.findFirst({ where: { id: txnId, userId }, include: { account: { select: { id: true, creditCardId: true, ledgerAccountId: true } } } });
    if (!t) throw new HttpError(404, 'not found');
    if (!(t.matchStatus === 'unmatched' || t.matchStatus === 'suggested') && !(await plainPersonal(userId, t.id))) throw new HttpError(409, 'this transaction is already linked; undo it first');
    const why = moveRefusal('darkbloom_cost', t.amountCents, isMapped(t.account));
    if (why) throw new HttpError(why.status, why.error);
    let sg: { kind?: string; orderIds?: number[] } | null = null;
    try { sg = t.suggestion ? JSON.parse(t.suggestion) : null; } catch { sg = null; }
    const refused = formRefusal({ amountCents: t.amountCents, suggestionKind: t.matchStatus === 'suggested' ? sg?.kind ?? null : null, suggestionOrderIds: sg?.orderIds ?? [], bloomEntryId: t.bloomEntryId });
    if (refused) throw new HttpError(409, refused);
    if (!d.url || !d.token) throw new HttpError(503, 'set the bloom-ledger address and key first');
    const abs = Math.abs(t.amountCents);
    const finish = async (data: Record<string, unknown>) => {
      await prisma.bankTransaction.update({ where: { id: t.id }, data });
      try { await writeLinks(t.id, userId, [{ txnId: t.id, kind: 'darkbloom_cost', refId: 0, amountCents: abs, note: 'Darkbloom cost' }], 'matched'); }
      catch (e) { await releaseEntry(t.id, d).catch(() => undefined); throw e; }
      await postAfterChange(userId);
    };

    if (req.mode === 'link') {
      const found = await findCandidates(t, d);
      if (!found.entries.some(e => e.id === req.entryId)) throw new HttpError(409, found.listing === 'ok' ? 'that ledger entry does not fit this row (amount, date) or is already used' : 'the ledger entries cannot be listed with this key, so nothing can be linked');
      await finish({ bloomEntryId: req.entryId, bloomLinked: true, bloomReceiptDone: true, bloomReceiptFile: null, bloomNote: null });
      return { entryId: req.entryId, linked: true, receipt: 'none', note: null };
    }

    const c = cleanCostInput(req);
    if (!c.ok) throw new HttpError(400, c.error);
    if (!req.receipt) throw new HttpError(400, 'attach the receipt file');
    if (!req.postAnyway) {
      const found = await findCandidates(t, d);
      if (found.entries.length) throw Object.assign(new HttpError(409, 'the ledger already has an entry with this amount and date: link to it, or post a new one anyway'), { candidates: found.entries });
    }
    const stored = await storeReceipt(t.id, req.receipt, d);
    if (!stored.ok) throw new HttpError(400, stored.error);
    const posted = await postBloomEntry(buildBankEntry(t, c.input), d);
    if (!posted.ok) throw new HttpError(posted.status, posted.error);
    await finish({ bloomEntryId: posted.id, bloomLinked: false, bloomReceiptFile: stored.rel, bloomReceiptDone: false, bloomNote: null });
    const done = await uploadBankReceipt(t.id, d).catch(() => false);
    const after = await prisma.bankTransaction.findUnique({ where: { id: t.id }, select: { bloomNote: true } });
    return { entryId: posted.id, linked: false, receipt: done ? 'uploaded' : 'pending', note: after?.bloomNote ?? null };
  });
}
