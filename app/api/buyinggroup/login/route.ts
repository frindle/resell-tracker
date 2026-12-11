import { getSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { login } from '@/lib/buyinggroup';
import { saveBgLogin } from '@/lib/bgAuth';
import { resolveBgLoginCreds } from '@/lib/bgLoginCreds';
import { NextRequest } from 'next/server';

export async function GET(req: NextRequest) {
  return POST(req);
}

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  const uid = userId ?? null;

  // Credentials typed in the body win field by field; anything blank falls back to the saved setting.
  let body: Record<string, string> = {};
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    body = await req.json().catch(() => ({})) as Record<string, string>;
  }
  const [e, p] = await Promise.all([getSetting(uid, 'bg_email'), getSetting(uid, 'bg_password')]);
  const { email, password } = resolveBgLoginCreds(body, { email: e?.value, password: p?.value });

  if (!email || !password) return new Response('BuyingGroup not configured', { status: 400 });

  try {
    const tokens = await login({ email, password }, uid);
    await saveBgLogin(uid, tokens);
    return new Response(null, { status: 204 });
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
