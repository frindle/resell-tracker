import { amazonReturnLabelRequest, checkAmazonLabelCommand, type PlanResultRegistry } from '@/lib/planResult';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';
import { prisma } from '@/lib/db';
import { CARRIER_PAGE_MAX_TEXT, saveCarrierPage } from '@/lib/carrierPageSave';
import { checkCarrierPlanCommand } from '@/lib/carrierPlan';
import { carrierKey } from '@/lib/carrierQueue';
import { saveAmazonEgift } from '@/lib/amazonEgift';
import { CASHSTAR_KIND } from '@/lib/cashstarEgift';
import { saveUberEgift } from '@/lib/uberEgift';
import { costcoEgiftHandler } from '@/lib/costcoEgiftDb';
import { readFaceValueInBackground } from '@/lib/egiftFaceValueDb';
import { commitMgcpCapture, saveOrderFile } from '@/lib/mgcpCaptureDb';
import { checkedAsin, parseCheck } from '@/lib/buyToday/check';
import { saveCheck } from '@/lib/buyToday/checkDb';

// One handler per plan name. Adding a plan that only reads a page needs none (an unknown plan answers 404 and the
// extension reports the failure); a plan whose result must be saved adds an entry here and deploys the tracker.
export const PLAN_RESULT_HANDLERS: PlanResultRegistry = {
  // An Amazon eGift page read by the amazonEgift plan: fills the order's pending card like POST /api/extension/mgcp.
  amazonEgift: ctx => saveAmazonEgift({
    findCommand: id => prisma.extensionCommand.findUnique({ where: { id }, select: { type: true, payload: true, status: true } }),
    orderVisibleTo: async (orderId, userId) => !!(await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true } })),
    findLink: (orderId, linkId) => prisma.orderMgcpLink.findFirst({ where: { id: linkId, orderId }, select: { status: true, giftCardId: true } }),
    saveFile: saveOrderFile,
    commitCapture: commitMgcpCapture,
    afterCapture: (orderId, giftCardId, image) => readFaceValueInBackground(orderId, giftCardId, image),
  }, ctx.userId, ctx.commandId, ctx.data, ctx.files),
  // A CashStar Best Buy eGift page read by the cashstarEgift plan: the Amazon handler with the CashStar link and command type. No face-value read: the card keeps the email's.
  cashstarEgift: ctx => saveAmazonEgift({
    findCommand: id => prisma.extensionCommand.findUnique({ where: { id }, select: { type: true, payload: true, status: true } }),
    orderVisibleTo: async (orderId, userId) => !!(await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true } })),
    findLink: (orderId, linkId) => prisma.orderMgcpLink.findFirst({ where: { id: linkId, orderId }, select: { status: true, giftCardId: true } }),
    saveFile: saveOrderFile,
    commitCapture: commitMgcpCapture,
  }, ctx.userId, ctx.commandId, ctx.data, ctx.files, CASHSTAR_KIND),
  // An Uber eGift card page read by the uberEgift plan: stores a new card on the order like POST /api/extension/mgcp.
  uberEgift: ctx => saveUberEgift({
    findCommand: id => prisma.extensionCommand.findUnique({ where: { id }, select: { type: true, payload: true, status: true } }),
    orderVisibleTo: async (orderId, userId) => !!(await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true } })),
    findLink: (orderId, linkId) => prisma.orderMgcpLink.findFirst({ where: { id: linkId, orderId }, select: { status: true, giftCardId: true } }),
    saveFile: saveOrderFile,
    commitCapture: commitMgcpCapture,
  }, ctx.userId, ctx.commandId, ctx.data, ctx.files),
  // A Costco eGift card page read by the costcoEgiftCards plan: saved like POST /api/extension/egift (a dry run saves nothing).
  costcoEgiftCards: costcoEgiftHandler,
  amazonReturnLabel: async ctx => {
    const row = ctx.commandId == null ? null : await prisma.extensionCommand.findUnique({ where: { id: ctx.commandId }, select: { type: true, payload: true, status: true } });
    const bad = checkAmazonLabelCommand(row, ctx.data);
    if (bad) return { status: 400, json: { error: bad } };
    return saveAmazonReturnLabel(ctx.userId, amazonReturnLabelRequest(ctx.data, ctx.files));
  },
  // A FedEx / UPS tracking page read by the trackCarrier plan: the same parse and rows as POST /api/extension/carrier-page.
  trackCarrier: async ctx => {
    const row = ctx.commandId == null ? null : await prisma.extensionCommand.findUnique({ where: { id: ctx.commandId }, select: { type: true, payload: true, status: true } });
    const bad = checkCarrierPlanCommand(row, ctx.data);
    if (bad) return { status: 400, json: { error: bad } };
    const text = String(ctx.data.text);
    if (text.length > CARRIER_PAGE_MAX_TEXT) return { status: 413, json: { error: 'page too large' } };
    const saved = await saveCarrierPage(ctx.userId, ctx.data.carrier as 'fedex' | 'ups', carrierKey(String(ctx.data.trackingNumber)), text);
    return { status: 200, json: { ok: true, status: saved.status } };
  },
  // An Amazon product page read by the productCheck plan: its stock and price for the Buy today list.
  productCheck: async ctx => {
    const row = ctx.commandId == null ? null : await prisma.extensionCommand.findUnique({ where: { id: ctx.commandId }, select: { type: true, payload: true, status: true } });
    const page = checkedAsin(row, ctx.data);
    if ('error' in page) return { status: 400, json: { error: page.error } };
    await saveCheck(page.asin, parseCheck(ctx.data, Date.now()));
    return { status: 200, json: { ok: true } };
  },
};
