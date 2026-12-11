import { upsertSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { getProfile } from '@/lib/bfmrWeb';
import { maskedLoginResult } from '@/lib/settingsMask';
import { unmasked } from '@/lib/secretPlaceholder';
import { NextRequest } from 'next/server';

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  const body = await req.json() as { email: string; password: string };
  const email = body.email;
  const password = unmasked(body.password ?? ''); // the mask is not a password
  if (!email || !password) return new Response('Missing credentials', { status: 400 });

  try {
    const uid = userId ?? null;
    const { apiKey, apiSecret, extToken } = await getProfile(email, password, uid);
    await Promise.all([
      upsertSetting(uid, 'bfmr_email', email),
      upsertSetting(uid, 'bfmr_password', password),
      upsertSetting(uid, 'bfmr_api_key', apiKey),
      upsertSetting(uid, 'bfmr_api_secret', apiSecret),
      ...(extToken ? [upsertSetting(uid, 'bfmr_ext_token', extToken)] : []),
    ]);

    return Response.json(maskedLoginResult({ apiKey, apiSecret, extToken }));
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
