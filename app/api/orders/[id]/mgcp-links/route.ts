import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { requireOrderUnlocked } from '@/lib/orderLock';
import { encryptSetting, decryptSetting } from '@/lib/secrets';
import { amazonEgiftCommand, amazonEgiftPayloadPrefix, FETCH_AMAZON_EGIFT, isAmazonEgiftLink } from '@/lib/amazonEgift';
import { AWAITING_CODE_SOURCE } from '@/lib/giftCardReview';
import { ensureLinkCard } from '@/lib/mgcpLinkCard';
import { handleGet, handlePost, handleDelete, type MgcpDeps } from '@/lib/mgcpLinkApi';

// Thin wiring: request logic and tests live in lib/mgcpLinkApi.ts.
export const dynamic = 'force-dynamic';

const deps: MgcpDeps = {
  getSessionUserId,
  orderVisibleTo: async (orderId, userId) =>
    !!(await prisma.order.findFirst({
      where: { id: orderId, ...(userId ? { userId } : { userId: null }) },
      select: { id: true },
    })),
  requireOrderUnlocked,
  listLinks: (orderId) =>
    prisma.orderMgcpLink.findMany({
      where: { orderId },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, giftCardId: true, updatedAt: true },
    }),
  createLink: async (orderId, linkEnc, linkHash) => {
    const existing = await prisma.orderMgcpLink.findUnique({
      where: { orderId_linkHash: { orderId, linkHash } },
      select: { id: true },
    });
    if (existing) return false;
    await prisma.orderMgcpLink.create({ data: { orderId, linkEnc, linkHash } });
    return true;
  },
  deleteLink: (orderId, linkId) => prisma.orderMgcpLink.deleteMany({ where: { id: linkId, orderId } }),
  encrypt: encryptSetting,
  retryLink: (orderId, linkId) =>
    prisma.$transaction(async (tx) => {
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
        where: { type: FETCH_AMAZON_EGIFT, payload: { startsWith: amazonEgiftPayloadPrefix(orderId) }, status: { in: ['pending', 'running'] } }, select: { id: true },
      });
      if (isAmazonEgiftLink(link) && !queued) await tx.extensionCommand.create({ data: amazonEgiftCommand(orderId, linkId, link) });
      return true;
    }),
};

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, { params }: Ctx) {
  return handleGet(deps, req, (await params).id);
}
export async function POST(req: Request, { params }: Ctx) {
  return handlePost(deps, req, (await params).id);
}
export async function DELETE(req: Request, { params }: Ctx) {
  return handleDelete(deps, req, (await params).id);
}
