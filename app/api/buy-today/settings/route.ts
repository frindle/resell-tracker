import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUserId } from '@/lib/auth';
import { loadSettings, saveSettings } from '@/lib/buyToday/load';

export const dynamic = 'force-dynamic';

export async function GET() {
  const uid = await getSessionUserId();
  if (!uid) return Response.json({ error: 'Sign in first' }, { status: 401 });
  try {
    return Response.json(await loadSettings(uid));
  } catch (e) {
    reportRouteFailure('app/api/buy-today/settings/route.ts', e);
    return Response.json({ error: 'The settings could not be read' }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  const uid = await getSessionUserId();
  if (!uid) return Response.json({ error: 'Sign in first' }, { status: 401 });
  const body = await req.json().catch(() => null) as { prefs?: unknown; bfmrSchedule?: unknown } | null;
  if (!body || typeof body.prefs !== 'object' || body.prefs === null) return Response.json({ error: 'No settings sent' }, { status: 400 });
  try {
    await saveSettings(uid, body.prefs, typeof body.bfmrSchedule === 'boolean' ? body.bfmrSchedule : undefined);
    return Response.json(await loadSettings(uid));
  } catch (e) {
    reportRouteFailure('app/api/buy-today/settings/route.ts', e);
    return Response.json({ error: 'The settings could not be saved' }, { status: 500 });
  }
}
