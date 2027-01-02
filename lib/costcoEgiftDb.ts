import { prisma, getSetting } from '@/lib/db';
import { decryptSetting } from '@/lib/secrets';
import { EGIFT_DEFAULT_EMAIL_KEY, pickEgiftEmail } from '@/lib/egiftEmail';
import { COSTCO_EGIFT_LINK_PREFIX, COSTCO_EMAIL_RE, costcoEgiftCommand, costcoRealPayloadWhere, FETCH_COSTCO_EGIFT } from '@/lib/costcoEgift';
import { saveCostcoEgift } from '@/lib/costcoEgift';
import { saveEgiftCard } from '@/lib/egiftCardSaveDb';
import type { PlanResultHandler } from '@/lib/planResult';

/**
 * Queues the costcoEgiftCards plan for an order with its saved delivery link and email (the order's, else the user's
 * default), like GET /api/extension/egift hands them to the built-in scrape. A real run already pending or running is reused.
 * 'missing' when the order has no usable link or email. Nothing here logs the link or email.
 */
export async function queueCostcoEgift(orderId: number, dryRun = false) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { userId: true, egiftLink: { select: { linkEnc: true } }, egiftEmail: { select: { emailEnc: true } } } });
  if (!order?.egiftLink) return { status: 'missing' as const };
  const link = decryptSetting(order.egiftLink.linkEnc);
  const def = await getSetting(order.userId, EGIFT_DEFAULT_EMAIL_KEY);
  const { email } = pickEgiftEmail(order.egiftEmail ? decryptSetting(order.egiftEmail.emailEnc) : null, def?.value);
  if (!link?.startsWith(COSTCO_EGIFT_LINK_PREFIX) || !email || !COSTCO_EMAIL_RE.test(email)) return { status: 'missing' as const };
  const open = await prisma.extensionCommand.findFirst({
    where: { ...(dryRun ? { type: FETCH_COSTCO_EGIFT, payload: { startsWith: `{"orderId":${orderId},"dryRun":1,` } } : costcoRealPayloadWhere(orderId)), status: { in: ['pending', 'running'] } },
  });
  if (open) return { status: 'open' as const, command: open };
  return { status: 'queued' as const, command: await prisma.extensionCommand.create({ data: costcoEgiftCommand(orderId, link, email, dryRun) }) };
}

/** The plan-result handler for costcoEgiftCards (see PLAN_RESULT_HANDLERS). */
export const costcoEgiftHandler: PlanResultHandler = ctx => saveCostcoEgift({
  findCommand: id => prisma.extensionCommand.findUnique({ where: { id }, select: { type: true, payload: true, status: true } }),
  saveCard: saveEgiftCard,
}, ctx.userId, ctx.commandId, ctx.data, ctx.files);
