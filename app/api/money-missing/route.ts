import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { openMoney } from '@/lib/moneyAlerts';
import { moneyReport, type MoneyItem } from '@/lib/moneyMissing';

export const dynamic = 'force-dynamic';

const CHUNK = 500;

/** The signed-in user's money missing list and its totals by reason and group, over the whole history. Reads only. */
export async function GET() {
  const uid = await getSessionUserId();
  if (uid == null) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });
  const { items, closed, failed } = await openMoney(uid);
  // The order number is for the user's own screen; the list itself never carries it, so no push can.
  const ids = [...new Set([...items, ...closed.map(c => c.item)].flatMap(i => (i.orderId == null ? [] : [i.orderId])))];
  const numbers = new Map<number, string | null>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    for (const o of await prisma.order.findMany({ where: { id: { in: ids.slice(i, i + CHUNK) } }, select: { id: true, orderNumber: true } })) numbers.set(o.id, o.orderNumber);
  }
  const row = (i: MoneyItem) => ({ ...i, orderNumber: i.orderId == null ? null : numbers.get(i.orderId) ?? null });
  return NextResponse.json({ items: items.map(row), closed: closed.map(c => ({ ...row(c.item), closedAs: c.as })), report: moneyReport(items), failed });
}
