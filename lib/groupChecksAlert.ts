import { getSetting, upsertSetting } from '@/lib/db';
import { sendPushover } from '@/lib/pushover';
import { withKeyedLock } from '@/lib/keyedLock';
import { loadGroupFindings, type PaidScope } from '@/lib/books/bank/groupChecksLoad';
import { dismissedMap } from '@/lib/books/bank/auditLoad';
import { applyDismissals } from '@/lib/books/bank/audit';
import { planGroupPush, mergeTold } from '@/lib/groupChecks';

// After a group sync (BFMR reservations, BuyingGroup commitments): run the cross-checks (lib/groupChecks.ts) and tell the
// person once about each new finding. They are on Needs a look either way; this only makes a sync say so. The told keys live
// in a per-user setting, so a restart never repeats a note. Never throws.
const TOLD_KEY = 'group_checks_told';
const KEEP = 400;

/**
 * `paidScope` is what the sync that just ran has also marked paid on the orders: only sync-orders does, so only it passes 'bfmr'; the
 * reservation and commitment syncs store group payments without marking orders paid and must not judge paid-vs-unpaid.
 * 'bfmr' judges paid-vs-unpaid only for `trackerOrderIds`, the orders whose tracker row was in this run's items (a run often sees
 * only part of the list); an order outside it is never pushed by this run.
 * The BFMR and BG alerts can run at once and share one told list: one at a time per user, or they overwrite each other and repeat.
 */
export function alertGroupChecks(userId: number, paidScope: PaidScope = 'none', trackerOrderIds?: ReadonlySet<number>): Promise<number> {
  return withKeyedLock(`group-checks-alert:${userId}`, () => alertNow(userId, paidScope, trackerOrderIds));
}

async function alertNow(userId: number, paidScope: PaidScope, trackerOrderIds?: ReadonlySet<number>): Promise<number> {
  try {
    const dismissed = await dismissedMap(userId);
    const findings = applyDismissals(await loadGroupFindings(userId, new Date(), paidScope, trackerOrderIds), dismissed);
    let told: string[] = [];
    try { const v = JSON.parse((await getSetting(userId, TOLD_KEY))?.value ?? '[]'); if (Array.isArray(v)) told = v.filter((x): x is string => typeof x === 'string'); } catch { /* none yet */ }
    const plan = planGroupPush(findings, new Set(told));
    if (!plan.text) return 0;
    const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
    if (key?.value && token?.value) await sendPushover(key.value, token.value, plan.text, 'Group check');
    await upsertSetting(userId, TOLD_KEY, JSON.stringify(mergeTold(told, plan.keys).slice(-KEEP)));
    console.log(`[group-checks] told=${plan.keys.length}`);
    return plan.keys.length;
  } catch (e) {
    console.error('[group-checks] alert failed:', String(e).slice(0, 160));
    return 0;
  }
}
