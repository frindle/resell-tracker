import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  await prisma.portalRate.delete({ where: { id: parseInt(id) } });
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/portal-rates/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
