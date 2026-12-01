import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { ownsRow } from '@/lib/rowOwner';

// The watcher must belong to the signed-in user; anything else answers 404.
async function ownedWatcher(id: string) {
  const userId = await getSessionUserId();
  if (userId == null) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  const watcher = await prisma.bfmrWatcher.findUnique({ where: { id: parseInt(id) } });
  if (!watcher || !ownsRow(userId, watcher.userId)) return new Response('Not found', { status: 404 });
  return watcher;
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  const watcher = await ownedWatcher(id);
  if (watcher instanceof Response) return watcher;
  await prisma.bfmrWatcher.delete({ where: { id: watcher.id } });
  return new Response(null, { status: 204 });
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
  const { id } = await params;
  const owned = await ownedWatcher(id);
  if (owned instanceof Response) return owned;
  const body = await req.json() as { active?: boolean };
  const watcher = await prisma.bfmrWatcher.update({
    where: { id: owned.id },
    data: { ...(body.active !== undefined ? { active: body.active } : {}) },
  });
  return Response.json(watcher);
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
