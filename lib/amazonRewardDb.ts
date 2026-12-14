import { prisma } from '@/lib/db';
import { applyAmazonRewards } from '@/lib/amazonReward';
import type { ParsedEmailOrder } from '@/lib/emailMessage';

/** Every Amazon Gift Card Reward email in a poll, applied to its order's retailerReward (only while that is still empty). Never throws. */
export async function applyAmazonRewardEmails(emails: readonly ParsedEmailOrder[]): Promise<void> {
  if (!emails.some(e => e.amazonReward)) return;
  try {
    const n = await applyAmazonRewards(emails, async (orderNumber, amount) =>
      (await prisma.order.updateMany({
        where: { platform: 'Amazon', orderNumber, retailerReward: null, cancelled: false },
        data: { retailerReward: amount },
      })).count);
    if (n) console.log(`[amazon-reward] filled=${n}`);
  } catch {
    console.error('[amazon-reward] run failed');
  }
}
