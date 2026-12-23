import { prisma, getSetting } from '@/lib/db';
import { decryptSetting } from '@/lib/secrets';
import { EGIFT_DEFAULT_EMAIL_KEY, pickEgiftEmail } from '@/lib/egiftEmail';

/** The address an order's e-gift page may be asked for: the order's own, else the user's default. Null when neither is set. */
export async function egiftEmailForOrder(orderId: number): Promise<string | null> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, select: { userId: true, egiftEmail: { select: { emailEnc: true } } } });
  if (!order) return null;
  const def = await getSetting(order.userId, EGIFT_DEFAULT_EMAIL_KEY);
  return pickEgiftEmail(order.egiftEmail ? decryptSetting(order.egiftEmail.emailEnc) : null, def?.value).email;
}
