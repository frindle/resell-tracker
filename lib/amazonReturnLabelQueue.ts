// The pure side of queueing Amazon return labels (no database): the email QR path, the skip rule, the reaper's cutoff.
import { amazonLabelSourceKey, amazonQrSourceKey } from './amazonReturnLabel.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

export const FETCH_RETURN_LABEL = 'FETCH_RETURN_LABEL';
export const FETCH_RETURN_LABEL_MAX_RUNNING_MS = 15 * 60 * 1000;
/** A return whose fetch failed this many times is not queued again (the settings page can still retry it by hand). */
export const FETCH_RETURN_LABEL_MAX_FAILURES = 3;
/** The wait after a failed fetch before the same return is queued again. */
export const FETCH_RETURN_LABEL_RETRY_AFTER_MS = 60 * 60 * 1000;

/** One earlier FETCH_RETURN_LABEL for the same return: its status and when it last changed. */
export type FetchRow = { status: string; updatedAt: Date };

/**
 * Whether a return's earlier fetches stop a new one: any not failed (pending, running, done, or anything else),
 * three failures, or a failure in the last hour. Without the failure rules, a fetch that fails the same way every
 * time was queued again on every email poll, all day.
 */
export function fetchBlocked(rows: readonly FetchRow[], now: Date): boolean {
  let failures = 0;
  let lastFailure = -Infinity;
  for (const r of rows) {
    if (r.status !== 'failed') return true;
    failures++;
    lastFailure = Math.max(lastFailure, r.updatedAt.getTime());
  }
  if (failures >= FETCH_RETURN_LABEL_MAX_FAILURES) return true;
  return failures > 0 && now.getTime() - lastFailure < FETCH_RETURN_LABEL_RETRY_AFTER_MS;
}

export type LabelOrder = { id: number; userId: number | null; blockedAddressPattern: string | null; darkbloomCategory: string | null };

/** Blocked-address orders are skipped, except Darkbloom ones (those are wanted at the home address). */
export const skipsReturnLabel = (o: { blockedAddressPattern: string | null; darkbloomCategory: string | null }): boolean =>
  o.blockedAddressPattern != null && o.darkbloomCategory == null;

export type QueueDeps = {
  ordersByNumber: (orderNumber: string) => Promise<LabelOrder[]>;
  hasAttachment: (orderId: number, sourceKey: string) => Promise<boolean>;
  /** Every earlier FETCH_RETURN_LABEL for this return, any status. */
  fetchRows: (rmaId: string) => Promise<FetchRow[]>;
  createCommand: (payload: string) => Promise<void>;
  reapStuck: () => Promise<number>;
  fetchQr: (url: string) => Promise<Buffer | null>;
  saveQr: (userId: number, body: unknown) => Promise<{ status: number; json: Record<string, unknown> }>;
};

/** The cutoff before which a 'running' fetch counts as stuck. */
export const stuckFetchCutoff = (now: Date): Date => new Date(now.getTime() - FETCH_RETURN_LABEL_MAX_RUNNING_MS);

/** Which ExtensionCommand rows the reaper fails: this type only, running, not touched since the cutoff. */
export const stuckFetchWhere = (now: Date) => ({
  type: FETCH_RETURN_LABEL, status: 'running', updatedAt: { lt: stuckFetchCutoff(now) },
});

// Per Amazon return email: when the email carries the QR image, download and save it (no flag needed); otherwise,
// or when that fails, queue one extension command to fetch the label from the logged-in return page (that part
// is off unless AMAZON_RETURN_LABEL_FETCH=1). Blocked non-Darkbloom orders are skipped on both paths.
// Safe on every poll: a return already queued or saved is skipped, and failed fetches back off (fetchBlocked). One email failing never stops the rest. Logs counts only.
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
      if (fetchBlocked(await deps.fetchRows(r.rmaId), new Date())) continue;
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
