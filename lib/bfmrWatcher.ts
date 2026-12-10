import { prisma, getSetting } from './db';
import { checkAndReserve } from './bfmrWeb';
import { sendPushover } from './pushover';
import { recordGroupAction } from './groupActionLog';
import { groupActionOutcome } from './groupActionLabels';
import { gated } from './primaryFlag.ts';

const POLL_MS = 2 * 60 * 1000; // 2 minutes

// A cycle still running when the next tick fires (slow BFMR) must not be
// overlapped: the second one would read the same still-active watcher and
// reserve the same deal again.
let cycleRunning = false;

async function runCycle() {
  if (cycleRunning) return;
  cycleRunning = true;
  try {
    await runCycleOnce();
  } finally {
    cycleRunning = false;
  }
}

async function runCycleOnce() {
  let watchers;
  try {
    watchers = await prisma.bfmrWatcher.findMany({ where: { active: true } });
  } catch {
    return;
  }

  for (const w of watchers) {
    try {
      const emailRow = await getSetting(w.userId, 'bfmr_email');
      const passwordRow = await getSetting(w.userId, 'bfmr_password');
      if (!emailRow?.value || !passwordRow?.value) {
        await prisma.bfmrWatcher.update({ where: { id: w.id }, data: { lastChecked: new Date(), lastResult: 'Missing BFMR credentials in Settings' } });
        continue;
      }

      let result: Awaited<ReturnType<typeof checkAndReserve>>;
      try {
        result = await checkAndReserve(emailRow.value, passwordRow.value, w.dealSlug, w.itemId, w.qty, w.userId);
      } catch (e) {
        await recordGroupAction({
          userId: w.userId, group: 'BFMR', action: 'reserve', source: 'auto', ...groupActionOutcome(e),
          summary: `reserve qty ${w.qty} failed`, detail: { dealSlug: w.dealSlug, itemId: w.itemId, qty: w.qty },
        });
        throw e;
      }
      await recordGroupAction({
        userId: w.userId, group: 'BFMR', action: 'reserve', source: 'auto',
        result: result.reserved ? 'ok' : result.unconfirmed ? 'error' : 'skipped',
        summary: result.reserved ? `reserved qty ${result.qtyReserved}` : result.unconfirmed ? 'BFMR did not confirm the reservation' : 'nothing available to reserve',
        detail: { dealSlug: w.dealSlug, itemId: w.itemId, qtyRequested: w.qty, qtyReserved: result.qtyReserved },
      });

      if (result.reserved) {
        await prisma.bfmrWatcher.update({
          where: { id: w.id },
          data: { active: false, reservedAt: new Date(), lastChecked: new Date(), lastResult: `Reserved ${result.qtyReserved}` },
        });

        const userKeyRow = await getSetting(w.userId, 'pushover_user_key');
        const appTokenRow = await getSetting(w.userId, 'pushover_app_token');
        if (userKeyRow?.value && appTokenRow?.value) {
          await sendPushover(
            userKeyRow.value,
            appTokenRow.value,
            `Got ${result.qtyReserved}x ${w.itemName ?? w.dealTitle ?? w.dealSlug}`,
            'BFMR: Reservation Secured',
          ).catch(() => {});
        }
      } else {
        await prisma.bfmrWatcher.update({
          where: { id: w.id },
          // Unconfirmed keeps the watcher ACTIVE: the next cycle looks again instead of
          // claiming a reservation BFMR never created.
          data: { lastChecked: new Date(), lastResult: result.unconfirmed ? 'Reserve sent but BFMR did not confirm it — retrying' : 'No slots available' },
        });
      }
    } catch (e) {
      await prisma.bfmrWatcher.update({
        where: { id: w.id },
        data: { lastChecked: new Date(), lastResult: `Error: ${String(e).slice(0, 200)}` },
      }).catch(() => {});
    }
  }
}

export function startWatcher() {
  const run = gated('bfmr-watcher', runCycle);
  run();
  setInterval(run, POLL_MS);
}
