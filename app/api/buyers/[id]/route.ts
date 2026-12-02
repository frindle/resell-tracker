import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { NextRequest } from 'next/server';

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  await prisma.buyer.delete({ where: { id: parseInt(id) } });
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/buyers/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
