import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { ownsRow } from '@/lib/rowOwner';
import { NextRequest } from 'next/server';

// The rule must belong to the signed-in user; anything else answers 404.
async function ownedRule(id: string) {
  const userId = await getSessionUserId();
  if (userId == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const rule = await prisma.shippingRule.findUnique({ where: { id: parseInt(id) }, select: { id: true, userId: true } });
  if (!rule || !ownsRow(userId, rule.userId)) return new Response('Not found', { status: 404 });
  return rule;
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  const rule = await ownedRule(id);
  if (rule instanceof Response) return rule;
  await prisma.shippingRule.delete({ where: { id: rule.id } });
  return new Response(null, { status: 204 });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  const owned = await ownedRule(id);
  if (owned instanceof Response) return owned;
  const { label, pattern, buyerId } = await req.json();
  const rule = await prisma.shippingRule.update({
    where: { id: owned.id },
    data: {
      ...(label !== undefined && { label }),
      ...(pattern !== undefined && { pattern }),
      buyerId: buyerId !== undefined ? (buyerId ? parseInt(buyerId) : null) : undefined,
    },
    include: { buyer: { select: { id: true, name: true } } },
  });
  return Response.json(rule);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
