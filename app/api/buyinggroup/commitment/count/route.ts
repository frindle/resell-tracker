import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getSessionUserId } from '@/lib/auth';
import { editCommitment } from '@/lib/buyinggroup';
import { NextRequest } from 'next/server';

// Sets a BG commitment's count (0 voids it). BG checks the count against what it counts as fulfilled;
// editCommitment throws on any refusal, so a 502 here means BG did not change anything.
export async function PATCH(req: NextRequest) {
  const userId = await getSessionUserId();
  if (!await isBgConfigured(userId ?? null)) return new Response('BuyingGroup not configured', { status: 400 });
  const { dealKey, itemKey, count, commitmentKey } = await req.json() as { dealKey: string; itemKey: string; count: number; commitmentKey?: string };
  if (!dealKey || !itemKey) return new Response('dealKey and itemKey required', { status: 400 });
  if (!Number.isInteger(count) || count < 0) return new Response('count must be a whole number, 0 or more', { status: 400 });
  try {
    const token = await getBgAccessToken(userId ?? null);
    const result = await editCommitment(token, dealKey, itemKey, count, typeof commitmentKey === 'string' && commitmentKey ? commitmentKey : undefined);
    return Response.json(result);
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
