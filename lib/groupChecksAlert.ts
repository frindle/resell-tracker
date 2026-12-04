import { getSetting, upsertSetting } from '@/lib/db';
import { sendPushover } from '@/lib/pushover';
import { loadGroupFindings } from '@/lib/books/bank/groupChecksLoad';
import { dismissedMap } from '@/lib/books/bank/auditLoad';
import { planGroupPush } from '@/lib/groupChecks';

// After a group sync (BFMR reservations, BuyingGroup commitments): run the cross-checks (lib/groupChecks.ts) and tell the
// person once about each new finding. They are on Needs a look either way; this only makes a sync say so. The told keys live
// in a per-user setting, so a restart never repeats a note. Never throws.
const TOLD_KEY = 'group_checks_told';
const KEEP = 400;

export async function alertGroupChecks(userId: number): Promise<number> {
  try {
    const dismissed = await dismissedMap(userId);
    const findings = (await loadGroupFindings(userId)).filter(f => dismissed.get(f.key) !== f.fingerprint);
    let told: string[] = [];
    try { const v = JSON.parse((await getSetting(userId, TOLD_KEY))?.value ?? '[]'); if (Array.isArray(v)) told = v.filter((x): x is string => typeof x === 'string'); } catch { /* none yet */ }
    const plan = planGroupPush(findings, new Set(told));
    if (!plan.text) return 0;
    const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
    if (key?.value && token?.value) await sendPushover(key.value, token.value, plan.text, 'Group check');
    await upsertSetting(userId, TOLD_KEY, JSON.stringify([...told, ...plan.keys].slice(-KEEP)));
    console.log(`[group-checks] told=${plan.keys.length}`);
    return plan.keys.length;
  } catch (e) {
    console.error('[group-checks] alert failed:', String(e).slice(0, 160));
    return 0;
  }
}
