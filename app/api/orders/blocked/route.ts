import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { deleteOrdersGuarded } from '@/lib/books/commissionService';
import { HttpError } from '@/lib/books/bank/service';
import { scheduleBooksReconcile } from '@/lib/books/service';
import { NextRequest } from 'next/server';

export const dynamic = 'force-dynamic';

// Bank links that pay for a blocked order: its charge, a Personal link that remembers it, or a Darkbloom cost.
const CHARGE_KINDS = ['order_charge', 'personal', 'darkbloom_cost'];

// Lists orders that were quarantined at import time because their shipping
// address matched a BlockedAddress pattern. Surfaces the matching pattern
// so the user can decide whether to allow or delete, and the bank rows
// already linked to each order (`charges`), so a handled one shows as handled.
export async function GET() {
  const uid = await getSessionUserId();
  const orders = await prisma.order.findMany({
    where: { userId: uid ?? null, blockedAddressPattern: { not: null } },
    include: { buyer: { select: { name: true } } },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const ids = orders.map(o => o.id);
  const links = uid == null || ids.length === 0 ? [] : await prisma.bankMatch.findMany({
    where: { userId: uid, kind: { in: CHARGE_KINDS }, refId: { in: ids } },
    select: { kind: true, refId: true, amountCents: true, txn: { select: { id: true, postedDate: true } } },
    orderBy: { id: 'asc' },
  });
  const byOrder = new Map<number, { txnId: number; postedDate: string; kind: string; cents: number }[]>();
  for (const l of links) {
    const list = byOrder.get(l.refId) ?? byOrder.set(l.refId, []).get(l.refId)!;
    list.push({ txnId: l.txn.id, postedDate: l.txn.postedDate, kind: l.kind, cents: l.amountCents });
  }
  return Response.json(orders.map(o => ({ ...o, charges: byOrder.get(o.id) ?? [] })));
}

// POST { ids: number[], action: 'allow' | 'block' | 'delete' }
// allow:  clears blockedAddressPattern + ignoredByRule so the order joins
//         the regular /orders list
// block:  the reverse, for an order imported before a pattern covered it
// delete: removes the orders entirely
export async function POST(req: NextRequest) {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });

  const { ids, action } = await req.json() as { ids?: number[]; action?: 'allow' | 'block' | 'delete' };
  if (!Array.isArray(ids) || ids.length === 0) {
    return Response.json({ error: 'ids required' }, { status: 400 });
  }
  if (action !== 'allow' && action !== 'block' && action !== 'delete') {
    return Response.json({ error: 'action must be allow, block or delete' }, { status: 400 });
  }
  scheduleBooksReconcile(uid);

  if (action === 'block') {
    const { count } = await prisma.order.updateMany({
      where: { id: { in: ids }, userId: uid, blockedAddressPattern: null },
      data: { blockedAddressPattern: 'Marked personal', ignoredByRule: true },
    });
    return Response.json({ blocked: count });
  }

  if (action === 'allow') {
    const { count } = await prisma.order.updateMany({
      where: { id: { in: ids }, userId: uid, blockedAddressPattern: { not: null } },
      data: { blockedAddressPattern: null, ignoredByRule: false },
    });
    return Response.json({ allowed: count });
  }

  // A paid commission on any of them refuses the whole delete (409); unpaid ones cascade and are reversed at once.
  const where = { userId: uid, blockedAddressPattern: { not: null } };
  try {
    const count = await deleteOrdersGuarded(uid, async () => (await prisma.order.findMany({ where: { id: { in: ids }, ...where }, select: { id: true } })).map(o => o.id), async picked => (await prisma.order.deleteMany({ where: { id: { in: picked }, ...where } })).count, true);
    return Response.json({ deleted: count });
  } catch (e) {
    if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}
