// "Retry" / "Cancel" rules for the Sync Status popup, kept as pure
// functions so they are testable without Prisma. The routes under
// app/api/extension/commands/[id]/{retry,cancel} apply the plan.
//
// Retry puts a failed or stuck row back on the queue of the worker that runs
// that type, without ever creating a second copy of work already pending:
// Amazon and Costco types go to the browser extension, the other retailers to the sidecar.

import { AMAZON_COMMAND_TYPES, COSTCO_COMMAND_TYPES } from './amazonSync.ts';
import { commandTarget } from './commandWorker.ts';
import { costcoPayloadInfo, FETCH_COSTCO_EGIFT } from './costcoEgift.ts';

export type QueueRow = {
  id: number;
  type: string;
  payload: string | null;
  status: string;
  targetBrowser: string | null;
};

/** Types the sidecar actually claims (sidecar/src/poll.js SITES). */
const SIDECAR_TYPES = new Set([
  'SYNC_WALMART', 'SYNC_WALMART_ORDER', 'SCRAPE_CBM', 'SCRAPE_MGCP',
]);
const AMAZON_TYPES: ReadonlySet<string> = new Set(AMAZON_COMMAND_TYPES);
const COSTCO_TYPES: ReadonlySet<string> = new Set(COSTCO_COMMAND_TYPES);
/**
 * Other types the popup may retry, on whatever target they already have.
 * FETCH_RETURN_LABEL: the email import never re-queues a return once a command
 * for it has run, so a failed label fetch (e.g. a new page format, fixed in a
 * later extension) is only fetched again through this Retry.
 */
const RETRY_ONLY_TYPES = new Set(['SYNC_BFMR', 'SCRAPE_EGIFT', 'FETCH_RETURN_LABEL', 'FETCH_AMAZON_EGIFT', 'FETCH_CASHSTAR_EGIFT', 'FETCH_UBER_EGIFT', 'FETCH_COSTCO_EGIFT']);

/** Where a retry of this type runs: the browser extension for Amazon and Costco, the sidecar for its own types, else null (keep the row's target). */
export function retryTarget(type: string): string | null {
  // BFMR keeps the row's own target even though commandTarget says sidecar.
  if (type === 'SYNC_BFMR') return null;
  return commandTarget(type);
}

/**
 * The command type a retry queues for this row, or null when the type is not
 * retryable at all. The legacy full SYNC_AMAZON retries as the extension's
 * passive page capture, SYNC_AMAZON_PAGES.
 */
export function retryType(type: string): string | null {
  if (type === 'SYNC_AMAZON') return 'SYNC_AMAZON_PAGES';
  return AMAZON_TYPES.has(type) || COSTCO_TYPES.has(type) || SIDECAR_TYPES.has(type) || RETRY_ONLY_TYPES.has(type) ? type : null;
}

export type RetryPlan =
  | { kind: 'unsupported' }
  | { kind: 'busy' }
  | { kind: 'already'; id: number }                              // pending copy exists on the target; just kick
  | { kind: 'retarget'; id: number; type: string; targetBrowser: string | null }
  | { kind: 'merge'; deleteId: number; keepId: number }          // drop this pending row, a copy exists on the target
  | { kind: 'create'; type: string; payload: string | null; targetBrowser: string | null }
  | { kind: 'link'; orderId: number; linkId: number }
  | { kind: 'costco'; orderId: number; dryRun: boolean };          // an ended Costco eGift read: queue it again from the order's saved link and email            // an ended eGift capture: re-read its link (the payload lost the link)

/** The target a retry of this row goes to (the row's own target when the type has no fixed worker, e.g. SYNC_BFMR). */
export function retryTargetFor(cmd: Pick<QueueRow, 'type' | 'targetBrowser'>): string | null {
  const type = retryType(cmd.type);
  return (type ? retryTarget(type) : null) ?? cmd.targetBrowser;
}

/** Who a target name refers to, for the popup text. */
export function workerLabel(target: string | null | undefined): string {
  return target === 'sidecar' ? 'the sidecar' : target === 'chrome' ? 'the browser extension' : 'a worker';
}

/** The one-line result of a successful retry, from the route's response body. */
export function retryQueuedMessage(body: { action?: string; id?: number; target?: string | null }): string {
  return `${body.action === 'already-queued' ? 'Already queued for' : 'Queued for'} ${workerLabel(body.target)} (#${body.id ?? '?'})`;
}

const EGIFT_TYPES = new Set(['FETCH_AMAZON_EGIFT', 'FETCH_CASHSTAR_EGIFT', 'FETCH_UBER_EGIFT']);
const posInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
function egiftIds(payload: string | null): { orderId: number; linkId: number } | null {
  try {
    const p = JSON.parse(payload ?? '') as { orderId?: unknown; linkId?: unknown } | null;
    return p && posInt(p.orderId) && posInt(p.linkId) ? { orderId: p.orderId, linkId: p.linkId } : null;
  } catch { return null; }
}

export function planRetry(cmd: QueueRow, pending: QueueRow[]): RetryPlan {
  const type = retryType(cmd.type);
  if (!type) return { kind: 'unsupported' };
  if (cmd.status === 'running') return { kind: 'busy' };

  // Types with no known worker keep the row's own target.
  const target = retryTargetFor(cmd);

  const sameWork = (o: QueueRow) =>
    o.id !== cmd.id && o.status === 'pending' && (o.type === type || o.type === cmd.type) && (o.payload ?? null) === (cmd.payload ?? null);
  const onTarget = (o: QueueRow) => o.type === type && o.targetBrowser === target;
  const others = pending.filter(sameWork);

  if (cmd.status === 'pending') {
    if (onTarget(cmd)) return { kind: 'already', id: cmd.id };
    const copy = others.find(onTarget);
    if (copy) return { kind: 'merge', deleteId: cmd.id, keepId: copy.id };
    return { kind: 'retarget', id: cmd.id, type, targetBrowser: target };
  }

  // An ended Costco read lost its link and email too: a failed one is queued again from the order.
  if (cmd.type === FETCH_COSTCO_EGIFT) {
    const p = costcoPayloadInfo(cmd.payload);
    return cmd.status === 'failed' && p ? { kind: 'costco', ...p } : { kind: 'unsupported' };
  }

  // An ended eGift capture's payload no longer has its link (a bearer secret), so a copy of it could only fail.
  // A failed one is read again from its saved link; a captured card is re-read from the order's link list instead.
  if (EGIFT_TYPES.has(cmd.type)) {
    const p = egiftIds(cmd.payload);
    return cmd.status === 'failed' && p ? { kind: 'link', ...p } : { kind: 'unsupported' };
  }

  // failed / done: queue fresh work unless a copy is already waiting.
  const copy = others.find(onTarget);
  if (copy) return { kind: 'already', id: copy.id };
  const waiting = others[0];
  if (waiting) return { kind: 'retarget', id: waiting.id, type, targetBrowser: target };
  return { kind: 'create', type, payload: cmd.payload, targetBrowser: target };
}

/** A pending or running row can be cancelled (marked failed); a finished one cannot. */
export function canCancel(status: string): boolean {
  return status === 'pending' || status === 'running';
}
