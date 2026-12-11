// Automatic BuyingGroup payment request, ACH only. Mode comes from BG_AUTO_PAYOUT: off (default, nothing runs),
// shadow (reads everything, logs what it would request, never posts) or on. The decision is lib/bgPayout.ts.
//
// Safety: one post per run, no retry (the next run re-reads get_payments and lib/bgPayout.ts skips for a payment
// in the last 24h plus timezone slack). On top: a process-wide guard on globalThis (instrumentation and route
// handlers load this module as separate copies) and a Setting row written BEFORE the post, so a restart or a crash
// mid-post never allows a second request. Logs carry mode, action and reason only, never keys, names or ids.
// Never calls set_ach_default, convert_points or a void endpoint.

import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { bgFetch, getPayments, type BGPayment } from '@/lib/buyinggroup';
import {
  parseMode, parseMax, planPayout, requestFields, confirmNewPayment,
  type AchAccount, type PayoutPlan,
} from '@/lib/bgPayout';
import { advanceWatch, parseWatchState } from '@/lib/bgPayoutWatch';
import { isBgSessionExpired } from '@/lib/bgAuthTokens';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';

export const WATCH_SETTING = 'bg_payout_watch';
export const LAST_POST_SETTING = 'bg_payout_last_post';
// Two runs moments apart (receipt email and timer) must not both post before BG's balance drops; no longer than that.
const GUARD_MS = 10 * 60 * 1000;
const g = globalThis as typeof globalThis & { __bgPayoutLastPost?: Map<number, number> };
const lastPostAt = (g.__bgPayoutLastPost ??= new Map<number, number>());

type BgReply = { status?: string; message?: string; payload?: Record<string, unknown> } | null;
const ok = (r: BgReply) => !!r && r.status === 'SUCCESS';

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

async function readInputs(token: string) {
  const conf = (await bgFetch('/app_settings/get_app_conf', token, { method: 'POST' })) as BgReply;
  const bal = (await bgFetch('/payment/get_balance', token, { method: 'POST' })) as BgReply;
  // Unverified: the site also sends buyer_id (null for the user's own account); it is omitted here.
  const acc = (await bgFetch('/payment/get_ach_accounts', token, { method: 'POST', body: form({ verified: 'true' }) })) as BgReply;
  const payments = await getPayments(token);
  const achMinimum = ok(conf) ? conf!.payload?.ach_minimum_amount : undefined;
  const balance = ok(bal) ? (bal!.payload?.balance as Record<string, unknown> | undefined)?.remaining_balance : undefined;
  const raw = ok(acc) && acc!.message !== 'NO_DATA_AVAILABLE' ? acc!.payload?.ach_accounts : [];
  const accounts: AchAccount[] = Array.isArray(raw)
    ? raw.map((a: Record<string, unknown>) => ({ key: String(a?.key ?? ''), default: a?.default === true }))
    : [];
  return { achMinimum, balance, accounts, payments };
}

async function runForUser(userId: number, mode: 'shadow' | 'on'): Promise<void> {
  const maxCap = parseMax(process.env.BG_AUTO_PAYOUT_MAX);
  const token = await getBgAccessToken(userId);
  const now = Date.now();
  const inputs = await readInputs(token);
  const plan: PayoutPlan = planPayout({ mode, ...inputs, maxCap });
  let payments: BGPayment[] = inputs.payments;
  let outcome = plan.action === 'skip' ? `skip reason=${plan.reason}` : 'request';

  if (plan.action === 'request' && mode === 'on') {
    const last = lastPostAt.get(userId);
    // Set synchronously, before any await, so a concurrent run in this process sees it.
    if (last == null || now - last >= GUARD_MS) lastPostAt.set(userId, now);
    const saved = Number((await getSetting(userId, LAST_POST_SETTING))?.value);
    if (last != null && now - last < GUARD_MS) {
      outcome = 'skip reason=already-posted-by-this-process';
    } else if (Number.isFinite(saved) && saved > 0 && now - saved < GUARD_MS) {
      outcome = 'skip reason=already-posted';
    } else {
      await upsertSetting(userId, LAST_POST_SETTING, String(now));
      try {
        const res = (await bgFetch('/payment/save_request', token, { method: 'POST', body: form(requestFields(plan)) })) as BgReply;
        await recordGroupAction({
          userId, group: 'BG', action: 'request_payout', source: 'auto', result: ok(res) ? 'ok' : 'error',
          summary: `payout request, ${(plan.amountCents / 100).toFixed(2)}`, detail: { amountCents: plan.amountCents },
        });
        if (!ok(res)) outcome = 'post-failed';
        else {
          payments = await getPayments(token);
          outcome = confirmNewPayment(inputs.payments, payments, plan.amountCents) ? 'requested' : 'unconfirmed';
        }
      } catch (e) {
        outcome = 'post-failed';
        await recordGroupAction({
          userId, group: 'BG', action: 'request_payout', source: 'auto', ...groupActionOutcome(e),
          summary: `payout request failed, ${(plan.amountCents / 100).toFixed(2)}`, detail: { amountCents: plan.amountCents },
        });
        console.warn(`[bg-payout] post threw: ${String(e).slice(0, 80).replace(/[0-9a-f]{8,}/gi, '?')}`);
      }
    }
  }
  console.log(`[bg-payout] mode=${mode} action=${plan.action} ${plan.action === 'request' ? `outcome=${outcome}` : outcome}`);

  // Read-only watcher state for the digest (lib/bgPayoutWatch.ts); never needed for the decision above.
  const prev = parseWatchState((await getSetting(userId, WATCH_SETTING))?.value);
  const next = advanceWatch(prev, payments, now, {
    overCap: plan.action === 'skip' && plan.reason === 'over-cap',
    balance: inputs.balance,
    shadowWould: mode === 'shadow' && plan.action === 'request',
  });
  await upsertSetting(userId, WATCH_SETTING, JSON.stringify(next));
}

/** Runs for every user with BuyingGroup set up. Never throws: a failure here must not touch the receipt sync. */
export async function runBgAutoPayout(): Promise<void> {
  const mode = parseMode(process.env.BG_AUTO_PAYOUT);
  if (mode === 'off') return;
  try {
    const users = await prisma.user.findMany({ select: { id: true } });
    for (const u of users) {
      if (!(await isBgConfigured(u.id))) continue;
      try { await runForUser(u.id, mode); }
      catch (e) {
        // Session expired, awaiting a browser login (lib/bgAuth.ts, already alerted once): not a payout failure, and
        // every run would stop here the same way, so skip quietly at info level instead of warning each run.
        if (isBgSessionExpired(e)) { console.log(`[bg-payout] mode=${mode} skipped: session expired, awaiting a browser login`); continue; }
        console.warn(`[bg-payout] mode=${mode} run failed: ${String(e).slice(0, 80).replace(/[0-9a-f]{8,}/gi, '?')}`);
      }
    }
  } catch (e) {
    console.warn(`[bg-payout] run failed: ${String(e).slice(0, 80)}`);
  }
}
