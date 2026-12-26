import { prisma, getSetting, upsertSetting } from './db';
import { sendPushover } from './pushover';
import { OPEN_RETURN_STATUSES } from '@/lib/returnStatus';
import { gated } from './primaryFlag.ts';
import { loadCommitmentRisks } from './commitmentExpiryRiskDb.ts';
import { runDeadlineCheckWith } from './deadlineRemindersCore.ts';
import { stillOwesShipmentWhere } from './deliveryDeadline.ts';
import { recordCheck, WHOLE_APP } from './alertHealth';

// Daily Pushover digest of orders approaching (or past) their group
// delivery deadline that still haven't shipped, stale returns and commitments at risk of missing their deadline.
// The Ships-By badge on /orders shows the same thing, but only when the page is open — this closes the loop when it
// isn't. The logic is lib/deadlineRemindersCore.ts; this wires the real database and Pushover.

export { PUSHOVER_MAX_MESSAGE } from './deadlineRemindersCore.ts';
const CHECK_MS = 6 * 60 * 60 * 1000; // evaluate 4×/day; sends at most once/day

export async function runDeadlineCheck(now: number = Date.now()): Promise<void> {
  const problem = await runDeadlineCheckWith({
    loadOrders: () => prisma.order.findMany({
      where: {
        ...stillOwesShipmentWhere(),
        deliveryDeadline: { not: null },
        OR: [{ trackingNumbers: null }, { trackingNumbers: '' }],
      },
      select: {
        userId: true, itemDescription: true, orderNumber: true,
        deliveryDeadline: true, platform: true,
      },
    }),
    // `requestedAt` is the OrderReturn's own clock (the retailer's return date when we have it), which is as close as
    // the per-item model gets to the old whole-order returnShippedAt stamp.
    loadStaleReturns: async olderThan => {
      const rows = await prisma.orderReturn.findMany({
        where: { status: { in: [...OPEN_RETURN_STATUSES] }, requestedAt: { lt: olderThan } },
        select: {
          requestedAt: true, itemName: true,
          order: { select: { userId: true, itemDescription: true, orderNumber: true, platform: true } },
        },
      });
      return rows.map(r => ({
        userId: r.order.userId,
        itemDescription: r.itemName || r.order.itemDescription,
        orderNumber: r.order.orderNumber,
        platform: r.order.platform,
        openedAt: r.requestedAt,
      }));
    },
    loadUserIds: async () => (await prisma.user.findMany({ select: { id: true } })).map(u => u.id),
    loadRisks: loadCommitmentRisks,
    getSetting,
    upsertSetting,
    send: sendPushover,
    now: () => now,
  });
  await recordCheck(WHOLE_APP, 'deadlines', problem, new Date(now)).catch(e => console.error('[deadline-reminder] run not recorded:', String(e).slice(0, 160)));
}

export function startDeadlineReminders(): void {
  // Small delay so boot-time DB migrations settle first.
  const run = gated('deadline-reminders', runDeadlineCheck);
  setTimeout(run, 60 * 1000);
  setInterval(run, CHECK_MS);
}
