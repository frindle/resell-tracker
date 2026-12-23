import { prisma } from '@/lib/db';
import { decryptSetting } from '@/lib/secrets';
import { amazonEgiftCommand, amazonEgiftLinkMarker, FETCH_AMAZON_EGIFT, isAmazonEgiftLink } from '@/lib/amazonEgift';
import { cashstarEgiftCommand, FETCH_CASHSTAR_EGIFT, isCashstarEgiftLink } from '@/lib/cashstarEgift';
import { egiftEmailForOrder } from '@/lib/egiftEmailDb';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { ensureLinkCard } from '@/lib/mgcpLinkCard';

/**
 * Read one failed or captured gift card link again: its card goes back to awaiting a code and the link to pending.
 * False when the link cannot be retried. Used by the order's link list and the Sync Status Retry.
 */
export function retryMgcpLink(orderId: number, linkId: number): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const l = await tx.orderMgcpLink.findFirst({
      where: { id: linkId, orderId, status: { in: ['failed', 'captured'] }, giftCardId: { not: null } },
      select: { giftCardId: true, linkEnc: true },
    });
    if (!l?.giftCardId) return false;
    // A card deleted since is made again pending; an existing one is reset.
    const card = await ensureLinkCard(tx, orderId, l.giftCardId);
    if (!card.created) await tx.giftCard.update({ where: { id: card.id }, data: { cardNumber: '', pin: null, codeSource: AWAITING_CODE_SOURCE } });
    await tx.orderMgcpLink.update({ where: { id: linkId }, data: { status: 'pending', giftCardId: card.id } });
    // The import run re-queues a capture only while its gift email is still listed, so an Amazon link is queued here.
    const link = decryptSetting(l.linkEnc);
    const queued = await tx.extensionCommand.findFirst({
      where: { type: FETCH_AMAZON_EGIFT, status: { in: ['pending', 'running'] }, payload: { contains: amazonEgiftLinkMarker(linkId) } }, select: { id: true },
    });
    if (isAmazonEgiftLink(link) && !queued) await tx.extensionCommand.create({ data: amazonEgiftCommand(orderId, linkId, link) });
    // A CashStar link is queued only here (a person's retry): the sync queues it once, because its page sits behind a bot check.
    if (isCashstarEgiftLink(link)) {
      const waiting = await tx.extensionCommand.findFirst({
        where: { type: FETCH_CASHSTAR_EGIFT, status: { in: ['pending', 'running'] }, payload: { contains: amazonEgiftLinkMarker(linkId) } }, select: { id: true },
      });
      if (!waiting) await tx.extensionCommand.create({ data: cashstarEgiftCommand(orderId, linkId, link, await egiftEmailForOrder(orderId)) });
    }
    return true;
  });
}
