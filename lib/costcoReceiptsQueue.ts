// Queues the costcoReceipts plan (config/plans.json) when an open Costco warehouse charge has no stored receipt: at most once a day.
import { prisma } from './db';
import { AMAZON_EXTENSION_TARGET } from './amazonSync.ts';
import { withKeyedLock } from './keyedLock.ts';
import { costcoWarehouseOf } from './books/match.ts';
import { laDay } from './books/dates.ts';
import { cents } from './books/money.ts';

export const COSTCO_RECEIPTS_PLAN = 'costcoReceipts';
export const COSTCO_RECEIPTS_PAYLOAD = JSON.stringify({ plan: COSTCO_RECEIPTS_PLAN, inputs: {} });
const DAY_MS = 86_400_000;
/** The plan reads the 5 newest receipts, so an older charge would only repeat the visit. */
const CHARGE_DAYS = 14;

export async function materializeCostcoReceipts(userId: number, now = new Date()): Promise<boolean> {
  return withKeyedLock(`costco-receipts:${userId}`, async () => {
    const charges = (await prisma.bankTransaction.findMany({
      where: { userId, pending: false, matchStatus: { in: ['unmatched', 'suggested'] }, amountCents: { lt: 0 }, postedDate: { gte: laDay(new Date(now.getTime() - CHARGE_DAYS * DAY_MS)) }, description: { contains: 'costco' } },
      select: { amountCents: true, description: true },
    })).filter(t => costcoWarehouseOf(t.description) != null);
    if (!charges.length) return false;
    const stored = new Set((await prisma.costcoReceipt.findMany({ select: { total: true } })).map(r => cents(r.total)));
    if (charges.every(t => stored.has(-t.amountCents))) return false;
    const recent = await prisma.extensionCommand.count({
      where: { type: 'RUN_PLAN', payload: COSTCO_RECEIPTS_PAYLOAD, OR: [{ status: 'pending' }, { createdAt: { gte: new Date(now.getTime() - DAY_MS) } }] },
    });
    if (recent) return false;
    await prisma.extensionCommand.create({ data: { type: 'RUN_PLAN', targetBrowser: AMAZON_EXTENSION_TARGET, payload: COSTCO_RECEIPTS_PAYLOAD } });
    console.log(`[costco-receipts] queued user=${userId}`);
    return true;
  });
}
