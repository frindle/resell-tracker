// The budget's hook in the bank sync. Runs INSIDE the sync lock: it takes no lock and makes no network call.
import { recordCheck } from '../alertHealth';
import { budgetAccess } from './access.ts';
import { ensureSeed } from './categories.ts';
import { applyStoreRules } from './applyRules.ts';
import { planBudgetAlertsRun } from './alertsRun.ts';
import type { AlertMessage } from './types.ts';

const codeOf = (e: unknown) => String((e as { code?: unknown } | null)?.code ?? 'error');

/** Returns the alert to send AFTER the lock is released. Never throws. */
export async function budgetAfterSync(userId: number, now: Date, opts: { alerts?: boolean } = {}): Promise<AlertMessage | null> {
  try {
    if (!(await budgetAccess(userId))) return null;
  } catch { return null; }
  try { await ensureSeed(userId); } catch (e) { console.warn('[budget] seed failed', codeOf(e)); }
  try { await applyStoreRules(userId); } catch (e) { console.warn('[budget] store rules failed', codeOf(e)); }
  if (opts.alerts === false) return null;
  try {
    return await planBudgetAlertsRun(userId, now);
  } catch (e) {
    await recordCheck(userId, 'budget', codeOf(e), now).catch(() => {});
    return null;
  }
}
