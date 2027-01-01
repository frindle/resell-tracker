import { getSessionUserId } from '@/lib/auth';
import { renewBigSkySession } from '@/lib/bigsky';
import { getSetting, upsertSetting } from '@/lib/db';
import { resolveExtensionUserId } from '@/lib/extensionAuth';

// The BigSky session, handed over by the extension when a person is signed in at bigskybuyers.com: its sign-in
// code now needs a CAPTCHA, so the tracker can't start a session by itself. GET: does the tracker need one?
// POST {cookie}: checked with BigSky before it is kept, and never sent back.

/** Ask for a new one a day before the health check starts warning (2 days). */
const SPARE_MS = 3 * 86_400_000;

export async function GET(req: Request) {
  const userId = resolveExtensionUserId(req, await getSessionUserId());
  if (!userId) return new Response('Unauthorized', { status: 401 });
  const [cookie, flag, expires] = await Promise.all(
    ['bigsky_cookie', 'bigsky_needs_login', 'bigsky_session_expires'].map(async k => (await getSetting(userId, k))?.value ?? ''),
  );
  const ok = !!cookie && !flag && !(Date.parse(expires) - Date.now() < SPARE_MS);
  return Response.json({ state: ok ? 'ok' : 'needed' });
}

export async function POST(req: Request) {
  const userId = resolveExtensionUserId(req, await getSessionUserId());
  if (!userId) return new Response('Unauthorized', { status: 401 });
  const cookie = ((await req.json().catch(() => null)) as { cookie?: unknown } | null)?.cookie;
  if (typeof cookie !== 'string' || cookie.length > 8000 || !/^[\x21-\x7e ]+$/.test(cookie) || !/session[^=;]*=/i.test(cookie)) {
    return new Response('That does not look like a BigSky session cookie', { status: 400 });
  }
  try {
    const session = await renewBigSkySession(cookie, userId);
    if (!session) return new Response('BigSky says this session is over', { status: 400 });
    const own = (await getSetting(userId, 'bigsky_email'))?.value?.trim().toLowerCase();
    if (own && session.email?.toLowerCase() !== own) return new Response('That session is for another BigSky account', { status: 400 });
    await upsertSetting(userId, 'bigsky_cookie', session.cookie);
    await upsertSetting(userId, 'bigsky_session_expires', session.expiresAt);
    await upsertSetting(userId, 'bigsky_session_updated', new Date().toISOString());
    await upsertSetting(userId, 'bigsky_needs_login', '');
    return Response.json({ ok: true, expiresAt: session.expiresAt });
  } catch (e) {
    return new Response(String(e).slice(0, 300), { status: 502 });
  }
}
