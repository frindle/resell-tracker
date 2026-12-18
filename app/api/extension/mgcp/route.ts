import { commitMgcpCapture, saveOrderFile } from '@/lib/mgcpCaptureDb';
import { prisma } from '@/lib/db';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { decryptSetting } from '@/lib/secrets';
import { handleList, handleCapture, handleStatus, type CaptureDeps } from '@/lib/mgcpCaptureApi';
import { extname } from 'path';

export const dynamic = 'force-dynamic';

const deps: CaptureDeps = {
  authorize: (req) => resolveExtensionUserId(req, null),
  orderVisibleTo: async (orderId, userId) =>
    !!(await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true } })),
  listOpenLinks: async (orderId) => {
    const links = await prisma.orderMgcpLink.findMany({
      where: { orderId, status: { not: 'captured' } },
      orderBy: { id: 'asc' },
      select: { id: true, linkEnc: true, status: true, giftCardId: true },
    });
    const ids = links.flatMap(l => (l.giftCardId != null ? [l.giftCardId] : []));
    const cards = ids.length ? await prisma.giftCard.findMany({ where: { id: { in: ids } }, select: { id: true, merchant: true, value: true } }) : [];
    return links.map(l => ({ ...l, card: cards.find(c => c.id === l.giftCardId) ?? null }));
  },
  findLink: (orderId, linkId) =>
    prisma.orderMgcpLink.findFirst({ where: { id: linkId, orderId }, select: { id: true, linkEnc: true, status: true, giftCardId: true } }),
  setLinkStatus: (orderId, linkId, status) =>
    prisma.orderMgcpLink.updateMany({ where: { id: linkId, orderId }, data: { status } }),
  saveFile: async (orderId, file) => saveOrderFile(orderId, new Uint8Array(await file.arrayBuffer()), extname(file.name) || ''),
  commitCapture: commitMgcpCapture,
  decrypt: decryptSetting,
};

export async function GET(req: Request) { return handleList(deps, req); }
export async function POST(req: Request) { return handleCapture(deps, req); }
export async function PATCH(req: Request) { return handleStatus(deps, req); }
