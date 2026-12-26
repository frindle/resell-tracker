import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { sendPushover } from '@/lib/pushover';
import { withKeyedLock } from '@/lib/keyedLock';
import { loadGroupRun, type PaidScope } from '@/lib/books/bank/groupChecksLoad';
import { dismissedMap } from '@/lib/books/bank/auditLoad';
import { applyDismissals } from '@/lib/books/bank/audit';
import { planGroupPush, mergeTold, forgettable, toldKey } from '@/lib/groupChecks';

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
    const run = await loadGroupRun(userId, new Date(), paidScope, trackerOrderIds);
    const all = run.findings;
    let told: string[] = [];
    try { const v = JSON.parse((await getSetting(userId, TOLD_KEY))?.value ?? '[]'); if (Array.isArray(v)) told = v.filter((x): x is string => typeof x === 'string'); } catch { /* none yet */ }
    // A finding this run judged and found absent is forgotten (told and dismissed), so a later recurrence is new: pushed once, shown on the page. A tracking finding on a commitment still open is only quiet (progress), not gone: its entries stay (run.held).
    const toldKeys = new Set(told.map(toldKey).filter((k): k is string => k != null));
    const drop = new Set(forgettable([...toldKeys, ...dismissed.keys()], new Set([...all.map(f => f.key), ...run.held]),
      // A paid check that errored judged nothing: its empty result must not forget a paid entry.
      { paidScope: run.paidFailed ? 'none' : paidScope, trackerOrderIds, told: toldKeys }));
    let changed = false;
    if (drop.size) {
      const keep = told.filter(e => !drop.has(toldKey(e) ?? ''));
      if (keep.length !== told.length) { told = keep; changed = true; }
      const gone = [...drop].filter(k => dismissed.has(k));
      if (gone.length) { await prisma.bankAuditDismissal.deleteMany({ where: { userId, key: { in: gone } } }); for (const k of gone) dismissed.delete(k); }
    }
    const findings = applyDismissals(all, dismissed);
    const plan = planGroupPush(findings, new Set(told));
    if (!plan.text) { if (changed) await upsertSetting(userId, TOLD_KEY, JSON.stringify(told.slice(-KEEP))); return 0; }
    const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
    if (!key?.value || !token?.value) {
      // Nobody was told, so nothing is written down as told: these go out once Pushover is set up.
      if (changed) await upsertSetting(userId, TOLD_KEY, JSON.stringify(told.slice(-KEEP)));
      return 0;
    }
    await sendPushover(key.value, token.value, plan.text, 'Group check');
    await upsertSetting(userId, TOLD_KEY, JSON.stringify(mergeTold(told, plan.keys).slice(-KEEP)));
    console.log(`[group-checks] told=${plan.keys.length}`);
    return plan.keys.length;
  } catch (e) {
    console.error('[group-checks] alert failed:', String(e).slice(0, 160));
    return 0;
  }
}
