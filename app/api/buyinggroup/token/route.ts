import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getSessionUserId } from '@/lib/auth';

export async function GET() {
  const userId = await getSessionUserId();
  const uid = userId ?? null;
  if (!await isBgConfigured(uid)) return new Response('BuyingGroup not configured', { status: 400 });
  try {
    const access = await getBgAccessToken(uid);
    // The access token stays on the server; the caller learns only that a session works.
    return Response.json({ ok: true, accessLast4: access.length >= 12 ? access.slice(-4) : null });
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
