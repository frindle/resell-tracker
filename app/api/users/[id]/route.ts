import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  if (await getSessionUserId() == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const body = await req.json();
  if (!body.name?.trim()) return new Response(null, { status: 204 });
  await prisma.user.update({ where: { id: parseInt(id) }, data: { name: body.name.trim() } });
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/users/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  if (await getSessionUserId() == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  await prisma.user.delete({ where: { id: parseInt(id) } });
  return new Response(null, { status: 204 });
  } catch (e) {
    reportRouteFailure('app/api/users/[id]/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
