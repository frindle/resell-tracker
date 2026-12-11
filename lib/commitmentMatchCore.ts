import {
  matchOrder, buyerGroups, bfmrCandidates, bgCandidates, bigskyCandidates,
  type Candidate, type MatchOutcome, type BfmrRow, type BgRow, type BigSkyRow,
} from './commitmentMatch.ts';
import { withKeyedLock } from './keyedLock.ts';

// The decision loop of lib/commitmentMatchRun.ts with its database access
// injected, so it can be tested without one.

export type MatchRunResult = {
  linked: number;
  /** Orders left unlinked, with why. Never includes orders that were skipped as already linked. */
  unplaced: { orderId: number; reason: Exclude<MatchOutcome['kind'], 'link'>; detail?: string }[];
  /** One short line per order: id and why it was or was not linked. No names, numbers or addresses. */
  lines: string[];
};

export type MatchStore = {
  /**
   * Orders from the id list that are unlinked, not cancelled, not locked and belong to the user. A link to a
   * commitment BG voided does not count; its deal is in replacesDeals.
   */
  loadOrders(ids: readonly number[]): Promise<{
    id: number; itemDescription: string | null; orderDate: Date;
    subtotalAmount?: number | null; cost?: number | null; buyer?: { name: string } | null;
    /** ASINs and the like from the order's captured packages. */
    identifiers?: readonly string[];
    /** BG deal ids of the voided commitments the order is still linked to. */
    replacesDeals?: readonly string[];
  }[]>;
  loadCandidateRows(): Promise<{ bfmr: BfmrRow[]; bg: BgRow[]; bigsky: BigSkyRow[] }>;
  /** Write the link and everything that follows from it. */
  link(candidate: Candidate, orderId: number, quantity: number): Promise<void>;
  /** Undo one link written by this run (used when a later allocation of the same order fails). */
  unlink?(candidate: Candidate, orderId: number): Promise<void>;
  /**
   * Called once per written link, only after EVERY allocation of the order linked (never for a link that was
   * rolled back). It must not undo the link: a throw here is logged and ignored.
   */
  afterLinked?(candidate: Candidate, orderId: number, quantity: number): Promise<void>;
};

// One run at a time per process: the hourly sweep and an import must not both claim the same remaining
// quantity. Orders and candidate rows are loaded inside the lock, so the "still unlinked" check and the
// remaining quantities are always current. The lock is keyed and lives on globalThis (lib/keyedLock.ts):
// Next loads this module once for instrumentation and again per route, so a module variable would give
// each entry point its own lock.
export function matchOrdersWith(
  store: MatchStore,
  orderIds: readonly number[],
  quantities: ReadonlyMap<number, number>,
  nowMs: number,
  itemCounts: ReadonlyMap<number, number> = new Map(),
): Promise<MatchRunResult> {
  return withKeyedLock('commitment-match', () => matchOrdersLocked(store, orderIds, quantities, nowMs, itemCounts));
}

/** Why an automatic link must not push its order number yet (null = push). */
export function pushSkipReason(buyer: { name: string } | null | undefined, cs: readonly Candidate[]): string | null {
  if (!buyerGroups(buyer === undefined ? null : buyer?.name ?? null)?.includes('BFMR')) return 'buyer is not explicitly BFMR';
  if (!cs.length || cs.some(c => c.group !== 'BFMR')) return 'not all rows are BFMR';
  if (cs[0].itemKey == null || cs.some(c => c.itemKey !== cs[0].itemKey)) return 'rows are not one deal item';
  return null;
}

async function matchOrdersLocked(
  store: MatchStore,
  orderIds: readonly number[],
  quantities: ReadonlyMap<number, number>,
  nowMs: number,
  /** Item counts from a placeholder name the order had before its real name came in ("Apple (2 items)"). */
  itemCounts: ReadonlyMap<number, number> = new Map(),
): Promise<MatchRunResult> {
  const result: MatchRunResult = { linked: 0, unplaced: [], lines: [] };
  if (!orderIds.length) return result;
  const orders = await store.loadOrders(orderIds);
  if (!orders.length) return result;
  const rows = await store.loadCandidateRows();

  // Units claimed in this run come off what the next order sees.
  const taken = new Map<string, number>();
  const key = (c: Candidate) => `${c.group}:${c.id}`;
  const candidates = (): Candidate[] => [
    ...bfmrCandidates(rows.bfmr),
    ...bgCandidates(rows.bg, nowMs),
    ...bigskyCandidates(rows.bigsky, nowMs),
  ].map(c => ({ ...c, remaining: c.remaining - (taken.get(key(c)) ?? 0) })).filter(c => c.remaining > 0);

  for (const o of orders) {
    const real = quantities.get(o.id);
    const known = real != null && Number.isInteger(real) && real > 0 ? real : null;
    const out = matchOrder({
      itemDescription: o.itemDescription, quantity: known, orderDateMs: o.orderDate.getTime(),
      amount: o.subtotalAmount ?? o.cost ?? null,
      buyer: o.buyer === undefined ? undefined : o.buyer?.name ?? null,
      itemCount: itemCounts.get(o.id) ?? null,
      identifiers: o.identifiers,
      replacesDeals: o.replacesDeals,
    }, candidates());
    if (out.kind !== 'link') {
      const detail = out.kind === 'none' ? out.detail : out.kind === 'several' ? `${out.candidates.length} rows` : undefined;
      result.unplaced.push({ orderId: o.id, reason: out.kind, ...(detail ? { detail } : {}) });
      result.lines.push(`order ${o.id}: not linked, ${out.kind}${detail ? ` (${detail})` : ''}`);
      continue;
    }
    const done: string[] = [];
    const written: { c: Candidate; quantity: number }[] = [];
    let failed = false;
    let failedAl: { c: Candidate; quantity: number } | null = null;
    for (const al of out.allocations) {
      const c = al.candidate;
      try {
        await store.link(c, o.id, al.quantity);
        taken.set(key(c), (taken.get(key(c)) ?? 0) + al.quantity);
        written.push({ c, quantity: al.quantity });
        done.push(`${c.group} x${al.quantity}`);
      } catch (e) {
        console.warn(`[commitment-match] link failed group=${c.group}:`, String(e).slice(0, 160));
        failed = true;
        failedAl = { c, quantity: al.quantity };
        break;
      }
    }
    // A later allocation failed: take back the earlier ones so the order is not left linked but short
    // (the sweep skips linked orders and would never retry it). If that is not possible, report it as partial.
    // The failed candidate too: link() may have created its row before a later step (recalc, sync) threw.
    // The unlink is a deleteMany, so it is harmless when nothing was written.
    if (failed && store.unlink) {
      const left: typeof written = [];
      if (failedAl) {
        try {
          await store.unlink(failedAl.c, o.id);
        } catch (e) {
          console.warn(`[commitment-match] rollback failed group=${failedAl.c.group}:`, String(e).slice(0, 160));
          taken.set(key(failedAl.c), (taken.get(key(failedAl.c)) ?? 0) + failedAl.quantity);
          left.push(failedAl);
        }
      }
      for (const w of written) {
        try {
          await store.unlink(w.c, o.id);
          taken.set(key(w.c), (taken.get(key(w.c)) ?? 0) - w.quantity);
        } catch (e) {
          console.warn(`[commitment-match] rollback failed group=${w.c.group}:`, String(e).slice(0, 160));
          left.push(w);
        }
      }
      done.length = 0;
      for (const w of left) done.push(`${w.c.group} x${w.quantity}`);
    }
    // Push only when the match is certain: the buyer is explicitly BFMR (no buyer lets every group match), every
    // allocation went to BFMR rows of one deal item. Anything else stays not-sent for a person's Retry.
    const skip = failed || !store.afterLinked ? null : pushSkipReason(o.buyer, written.map(w => w.c));
    if (skip && written.some(w => w.c.group === 'BFMR')) result.lines.push(`order ${o.id}: BFMR order number not pushed, ${skip}`);
    if (!failed && store.afterLinked && !skip) {
      for (const w of written) {
        try {
          await store.afterLinked(w.c, o.id, w.quantity);
        } catch (e) {
          console.warn('[commitment-match] after-link step failed group=%s:', w.c.group, String(e).slice(0, 160));
        }
      }
    }
    if (failed && done.length) {
      result.unplaced.push({ orderId: o.id, reason: 'none', detail: 'partial' });
      result.lines.push(`order ${o.id}: PARTIAL, linked ${done.join(' + ')} of ${out.allocations.length} rows, needs a person`);
    } else if (done.length) {
      result.linked++;
      result.lines.push(`order ${o.id}: linked ${done.join(' + ')} by ${out.by}`);
    } else {
      result.unplaced.push({ orderId: o.id, reason: 'none', detail: 'write-failed' });
      result.lines.push(`order ${o.id}: not linked, write failed`);
    }
  }
  console.log(`[commitment-match] orders=${orders.length} linked=${result.linked} unplaced=${result.unplaced.length}`);
  return result;
}
