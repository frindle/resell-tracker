// One watcher cycle with its I/O injected (relative .ts imports only so it loads under
// `node --experimental-strip-types`). lib/bfmrWatcher.ts wires the real deps.
import { watcherNotReservedUpdate, isReserveNotSent } from './bfmrReservationHealth.ts';

export interface WatcherRow {
  id: number;
  userId: number | null;
  dealSlug: string;
  dealTitle?: string | null;
  itemId: number;
  itemName?: string | null;
  qty: number;
}

export interface ReserveOutcome {
  reserved: boolean;
  available?: boolean;
  qtyReserved: number;
  unconfirmed?: boolean;
}

export interface WatcherDeps {
  listActive(): Promise<WatcherRow[]>;
  getSetting(userId: number | null, key: string): Promise<{ value: string } | null>;
  checkAndReserve(email: string, password: string, dealSlug: string, itemId: number, qty: number, userId: number | null): Promise<ReserveOutcome>;
  updateWatcher(id: number, data: Record<string, unknown>): Promise<void>;
  recordAction(a: Record<string, unknown>): Promise<void>;
  outcomeOf(e: unknown): Record<string, unknown>;
  notify(userId: number | null, userKey: string, appToken: string, message: string, title: string): Promise<void>;
}

export async function runWatcherCycle(deps: WatcherDeps): Promise<void> {
  let watchers: WatcherRow[];
  try {
    watchers = await deps.listActive();
  } catch {
    return;
  }

  for (const w of watchers) {
    try {
      const emailRow = await deps.getSetting(w.userId, 'bfmr_email');
      const passwordRow = await deps.getSetting(w.userId, 'bfmr_password');
      if (!emailRow?.value || !passwordRow?.value) {
        await deps.updateWatcher(w.id, { lastChecked: new Date(), lastResult: 'Missing BFMR credentials in Settings' });
        continue;
      }

      let result: ReserveOutcome;
      try {
        result = await deps.checkAndReserve(emailRow.value, passwordRow.value, w.dealSlug, w.itemId, w.qty, w.userId);
      } catch (e) {
        await deps.recordAction({
          userId: w.userId, group: 'BFMR', action: 'reserve', source: 'auto', ...deps.outcomeOf(e),
          summary: `reserve qty ${w.qty} failed`, detail: { dealSlug: w.dealSlug, itemId: w.itemId, qty: w.qty },
        });
        if (isReserveNotSent(e)) {
          // Failed before the reserve request went out: nothing can have been reserved, so
          // stay active and try again next cycle.
          await deps.updateWatcher(w.id, { lastChecked: new Date(), lastResult: `Error before reserving: ${String(e).slice(0, 160)}` });
          continue;
        }
        // The POST (5xx / timeout) may still have taken effect on BFMR. Staying active would
        // reserve a second time on the next tick, so stop and ask for a manual check.
        await deps.updateWatcher(w.id, {
          active: false,
          lastChecked: new Date(),
          lastResult: `Reserve request failed (${String(e).slice(0, 160)}) — check BFMR before re-enabling`,
        });
        continue;
      }
      await deps.recordAction({
        userId: w.userId, group: 'BFMR', action: 'reserve', source: 'auto',
        result: result.reserved ? 'ok' : result.unconfirmed ? 'error' : 'skipped',
        summary: result.reserved ? `reserved qty ${result.qtyReserved}` : result.unconfirmed ? 'BFMR did not confirm the reservation' : 'nothing available to reserve',
        detail: { dealSlug: w.dealSlug, itemId: w.itemId, qtyRequested: w.qty, qtyReserved: result.qtyReserved },
      });

      if (result.reserved) {
        await deps.updateWatcher(w.id, { active: false, reservedAt: new Date(), lastChecked: new Date(), lastResult: `Reserved ${result.qtyReserved}` });
        const userKeyRow = await deps.getSetting(w.userId, 'pushover_user_key');
        const appTokenRow = await deps.getSetting(w.userId, 'pushover_app_token');
        if (userKeyRow?.value && appTokenRow?.value) {
          await deps.notify(
            w.userId, userKeyRow.value, appTokenRow.value,
            `Got ${result.qtyReserved}x ${w.itemName ?? w.dealTitle ?? w.dealSlug}`,
            'BFMR: Reservation Secured',
          ).catch(() => {});
        }
      } else {
        // Unconfirmed DEACTIVATES the watcher: the POST may have created the reservation,
        // and a retry without a confirmed read-back would reserve twice.
        await deps.updateWatcher(w.id, { lastChecked: new Date(), ...watcherNotReservedUpdate(result) });
      }
    } catch (e) {
      await deps.updateWatcher(w.id, { lastChecked: new Date(), lastResult: `Error: ${String(e).slice(0, 200)}` }).catch(() => {});
    }
  }
}
