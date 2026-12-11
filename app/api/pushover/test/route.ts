import { NextRequest } from 'next/server';
import { getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { SECRET_PLACEHOLDER } from '@/lib/secretPlaceholder';
import { sendPushover } from '@/lib/pushover';

export async function POST(req: NextRequest) {
  const body = await req.json() as { userKey: string; appToken: string };
  const userKey = body.userKey;
  // A blank token means the saved one (the settings page never holds it).
  const uid = await getSessionUserId();
  const appToken = (body.appToken && body.appToken !== SECRET_PLACEHOLDER ? body.appToken : '') || (await getSetting(uid ?? null, 'pushover_app_token'))?.value || '';
  if (!userKey || !appToken) return new Response('Missing credentials', { status: 400 });

  try {
    await sendPushover(userKey, appToken, 'Pushover is connected to Resell Tracker.', 'Test Notification');
    return new Response(null, { status: 204 });
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
