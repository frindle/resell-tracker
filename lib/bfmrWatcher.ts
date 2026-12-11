import { prisma, getSetting } from './db';
import { checkAndReserve } from './bfmrWeb';
import { sendPushover } from './pushover';
import { recordGroupAction } from './groupActionLog';
import { groupActionOutcome } from './groupActionLabels';
import { gated } from './primaryFlag.ts';
import { runWatcherCycle } from './bfmrWatcherCycle.ts';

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
  await runWatcherCycle({
    listActive: () => prisma.bfmrWatcher.findMany({ where: { active: true } }),
    getSetting: async (userId, key) => (await getSetting(userId, key)) ?? null,
    checkAndReserve,
    updateWatcher: async (id, data) => { await prisma.bfmrWatcher.update({ where: { id }, data }); },
    recordAction: async (a) => { await recordGroupAction(a as Parameters<typeof recordGroupAction>[0]); },
    outcomeOf: (e) => groupActionOutcome(e),
    notify: async (_userId, userKey, appToken, message, title) => { await sendPushover(userKey, appToken, message, title); },
  });
}

export function startWatcher() {
  const run = gated('bfmr-watcher', runCycle);
  run();
  setInterval(run, POLL_MS);
}
