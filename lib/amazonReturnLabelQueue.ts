// The pure side of queueing Amazon return labels (no database): the email QR path, the skip rule, the reaper's cutoff.
import { amazonLabelSourceKey, amazonQrSourceKey } from './amazonReturnLabel.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

export const FETCH_RETURN_LABEL = 'FETCH_RETURN_LABEL';
export const FETCH_RETURN_LABEL_MAX_RUNNING_MS = 15 * 60 * 1000;

export type LabelOrder = { id: number; userId: number | null; blockedAddressPattern: string | null; darkbloomCategory: string | null };

/** Blocked-address orders are skipped, except Darkbloom ones (those are wanted at the home address). */
export const skipsReturnLabel = (o: { blockedAddressPattern: string | null; darkbloomCategory: string | null }): boolean =>
  o.blockedAddressPattern != null && o.darkbloomCategory == null;

export type QueueDeps = {
  ordersByNumber: (orderNumber: string) => Promise<LabelOrder[]>;
  hasAttachment: (orderId: number, sourceKey: string) => Promise<boolean>;
  hasCommand: (rmaId: string) => Promise<boolean>;
  createCommand: (payload: string) => Promise<void>;
  reapStuck: () => Promise<number>;
  fetchQr: (url: string) => Promise<Buffer | null>;
  saveQr: (userId: number, body: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;
};

/** The most label fetches the email import queues for one return; past it only the popup's Retry runs it again. */
export const FETCH_RETURN_LABEL_MAX_QUEUED = 3;

/** An earlier FETCH_RETURN_LABEL for the same return: its status and stored result (JSON text, or null). */
export type PriorFetch = { status: string; result: string | null };

const reapedTimeout = (result: string | null): boolean => {
  try { return (JSON.parse(result ?? '') as { error?: unknown }).error === 'timed out'; } catch { return false; }
};

/**
 * Whether earlier commands for a return stop the email import queueing another. Any command still waiting, running or done
 * blocks, and so does one that failed on the page: the import runs every few minutes, so re-queueing a page failure retried
 * it forever. Only a run the reaper failed ('timed out': the browser died mid-run) may be queued again, up to the cap.
 */
export function blocksRequeue(prior: readonly PriorFetch[]): boolean {
  if (prior.length >= FETCH_RETURN_LABEL_MAX_QUEUED) return true;
  return prior.some(p => p.status !== 'failed' || !reapedTimeout(p.result));
}

/** The cutoff before which a 'running' fetch counts as stuck. */
export const stuckFetchCutoff = (now: Date): Date => new Date(now.getTime() - FETCH_RETURN_LABEL_MAX_RUNNING_MS);

/** A plan2 eGift run is capped at 20 min in the extension (PLAN2_CAPS.runMs); past an hour its worker is gone. */
export const FETCH_AMAZON_EGIFT_MAX_RUNNING_MS = 60 * 60 * 1000;

/** Which ExtensionCommand rows the reaper fails: running label fetches past 15 min, running eGift plan runs past an hour. */
export const stuckFetchWhere = (now: Date) => ({
  status: 'running',
  OR: [
    { type: FETCH_RETURN_LABEL, updatedAt: { lt: stuckFetchCutoff(now) } },
    { type: 'FETCH_AMAZON_EGIFT', updatedAt: { lt: new Date(now.getTime() - FETCH_AMAZON_EGIFT_MAX_RUNNING_MS) } },
    { type: 'FETCH_CASHSTAR_EGIFT', updatedAt: { lt: new Date(now.getTime() - FETCH_AMAZON_EGIFT_MAX_RUNNING_MS) } },
  ],
});

// Per Amazon return email: when the email carries the QR image, download and save it (no flag needed); otherwise,
// or when that fails, queue one extension command to fetch the label from the logged-in return page (that part
// is off unless AMAZON_RETURN_LABEL_FETCH=1). Blocked non-Darkbloom orders are skipped on both paths.
// Safe on every poll: a return already queued, saved or failed on the page is skipped (blocksRequeue). One email failing never stops the rest. Logs counts only.
export async function queueAmazonReturnLabelFetches(
  emails: readonly ParsedEmailOrder[], deps: QueueDeps,
): Promise<{ seen: number; queued: number; saved: number }> {
  const scrapeOn = process.env.AMAZON_RETURN_LABEL_FETCH === '1';
  let seen = 0;
  let queued = 0;
  let saved = 0;
  let failed = 0;
  let reaped = 0;
  try { reaped = await deps.reapStuck(); } catch { /* the reaper never blocks queueing */ }
  for (const e of emails) {
    const r = e.amazonReturn;
    if (!r?.orderNumber) continue;
    if (!r.qrImageUrl && !scrapeOn) continue;
    seen++;
    try {
      const orders = await deps.ordersByNumber(r.orderNumber);
      if (orders.length !== 1) continue;
      const order = orders[0];
      if (skipsReturnLabel(order)) continue;
      // Saved either as the page's label or as the QR from the email (its own key).
      if (await deps.hasAttachment(order.id, amazonLabelSourceKey(r.rmaId)) || await deps.hasAttachment(order.id, amazonQrSourceKey(r.rmaId))) continue;
      if (r.qrImageUrl && order.userId != null) {
        const bytes = await deps.fetchQr(r.qrImageUrl);
        if (bytes) {
          const ans = await deps.saveQr(order.userId, {
            orderId: order.id, store: 'amazon', rmaId: r.rmaId, parts: [{ role: 'qr', data: bytes.toString('base64') }],
          });
          if (ans.status === 200 && ans.json.saved === true) { saved++; continue; }
          if (ans.status === 200 && ans.json.reason === 'exists') continue; // already stored: nothing to scrape
        }
      }
      if (!scrapeOn) continue;
      if (await deps.hasCommand(r.rmaId)) continue;
      await deps.createCommand(JSON.stringify({
        orderId: order.id, orderNumber: r.orderNumber, store: 'amazon', contractId: r.contractId, rmaId: r.rmaId, labelUrl: r.labelUrl,
      }));
      queued++;
    } catch {
      failed++;
    }
  }
  if (seen || reaped) console.log(`[amazon-return-label] seen=${seen} queued=${queued} saved=${saved}${failed ? ` failed=${failed}` : ''}${reaped ? ` reaped=${reaped}` : ''}`);
  return { seen, queued, saved };
}
