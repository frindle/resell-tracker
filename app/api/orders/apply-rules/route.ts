import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { mergeUserEditedFields } from '@/lib/orderFieldSync';
import { matchShippingRule } from '@/lib/shippingRuleMatch';
import { matchAfterBuyerChange } from '@/lib/buyerChangeMatch';

export async function POST() {
  try {
  const userId = await getSessionUserId();
  const userFilter = userId ? { userId } : { userId: null };

  const [orders, rules] = await Promise.all([
    prisma.order.findMany({
      where: { ...userFilter, buyerId: null, locked: false, shippingAddress: { not: null } },
      select: { id: true, shippingAddress: true, userEditedFields: true },
    }),
    prisma.shippingRule.findMany({
      where: { ...userFilter, buyerId: { not: null } },
      select: { pattern: true, buyerId: true },
    }),
  ]);

  let updated = 0;
  const changes: { id: number; before: number | null; after: number }[] = [];
  for (const order of orders) {
    const match = matchShippingRule(order.shippingAddress, rules);
    if (match?.buyerId) {
      await prisma.order.update({ where: { id: order.id }, data: { buyerId: match.buyerId, userEditedFields: mergeUserEditedFields(order.userEditedFields, ['buyerId']) } });
      updated++;
      changes.push({ id: order.id, before: null, after: match.buyerId });
    }
  }

  await matchAfterBuyerChange(userId ?? null, changes);
  return Response.json({ updated, scanned: orders.length });
  } catch (e) {
    reportRouteFailure('app/api/orders/apply-rules/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
