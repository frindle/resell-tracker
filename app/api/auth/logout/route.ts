import { reportRouteFailure } from '@/lib/escalationFailures';
import { clearSessionCookie } from '@/lib/auth';

export async function POST() {
  try {
  const res = new Response(null, { status: 204 });
  res.headers.set('Set-Cookie', clearSessionCookie());
  return res;
  } catch (e) {
    reportRouteFailure('app/api/auth/logout/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
