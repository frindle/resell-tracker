// A BFMR payment email means BFMR just paid: pull the tracker once so the orders show paid. Emails arrive in bursts,
// so a run is skipped when one started less than the window ago. Pure: the caller passes the sync and the clock.

export const BFMR_PAYMENT_SYNC_WINDOW_MS = 10 * 60 * 1000;

let lastRun = 0;

/** Runs `sync` unless one ran within the window. Returns whether it ran; a failed run still counts (no retry storm). */
export async function syncAfterBfmrPayment(sync: () => Promise<void>, now = Date.now(), windowMs = BFMR_PAYMENT_SYNC_WINDOW_MS): Promise<boolean> {
  if (now - lastRun < windowMs) return false;
  lastRun = now;
  await sync();
  return true;
}

export function resetBfmrPaymentSyncForTest(): void { lastRun = 0; }
