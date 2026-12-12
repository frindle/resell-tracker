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

  // Credentials typed in the body win; the saved email and password are used only together (see resolveLoginCreds).
  let body: Record<string, string> = {};
  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    body = await req.json().catch(() => ({})) as Record<string, string>;
  }
  const [e, p] = await Promise.all([getSetting(uid, 'bg_email'), getSetting(uid, 'bg_password')]);
  const { email, password, error } = resolveBgLoginCreds(body, { email: e?.value, password: p?.value });

  if (error) return new Response(error, { status: 400 });
  if (!email || !password) return new Response('BuyingGroup not configured', { status: 400 });

  try {
    const tokens = await login({ email, password }, uid);
    await saveBgLogin(uid, tokens);
    return new Response(null, { status: 204 });
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
