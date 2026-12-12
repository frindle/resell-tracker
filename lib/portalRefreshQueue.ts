import { prisma } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { withKeyedLock } from '@/lib/keyedLock';
import { inFlightPortalRefresh, portalRefreshPayload, REFRESH_PORTAL_RATES, shouldQueuePortalRefresh } from '@/lib/portalRefresh';

// Database side of lib/portalRefresh.ts. Called when the Chrome extension polls
// for commands; the extension itself handles the command.
export async function materializePortalRateRefresh(now = new Date()): Promise<boolean> {
  return withKeyedLock('portal_rate_refresh', async () => {
    const [recent, last, rateRows] = await Promise.all([
      prisma.extensionCommand.findMany({
        where: { type: REFRESH_PORTAL_RATES, status: { in: ['pending', 'running'] } },
        select: { status: true, createdAt: true, updatedAt: true },
      }),
      prisma.extensionCommand.findFirst({
        where: { type: REFRESH_PORTAL_RATES },
        orderBy: { createdAt: 'desc' },
        select: { status: true, createdAt: true, updatedAt: true },
      }),
      prisma.portalRate.findMany({ distinct: ['merchant'], select: { merchant: true } }),
    ]);
    const t = (r: { status: string; createdAt: Date; updatedAt: Date }) => ({ status: r.status, createdAt: r.createdAt.getTime(), updatedAt: r.updatedAt.getTime() });
    const merchants = rateRows.map(r => r.merchant);
    if (!shouldQueuePortalRefresh(now.getTime(), merchants, last ? t(last) : null, inFlightPortalRefresh(now.getTime(), recent.map(t)))) return false;
    await prisma.extensionCommand.create({
      data: { type: REFRESH_PORTAL_RATES, targetBrowser: AMAZON_EXTENSION_TARGET, payload: JSON.stringify(portalRefreshPayload(merchants)) },
    });
    console.log(`[portal-refresh] queued (${merchants.length} merchants)`);
    return true;
  });
}
