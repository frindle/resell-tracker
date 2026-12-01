import { reportRouteFailure } from '@/lib/escalationFailures';
import { getSessionUser } from '@/lib/auth';

export async function GET() {
  try {
  const user = await getSessionUser();
  if (!user) return Response.json(null, { status: 401 });
  return Response.json(user);
  } catch (e) {
    reportRouteFailure('app/api/auth/me/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
