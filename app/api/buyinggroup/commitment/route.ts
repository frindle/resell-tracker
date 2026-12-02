import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getSessionUserId } from '@/lib/auth';
import { saveCommitment, editCommitment } from '@/lib/buyinggroup';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome } from '@/lib/groupActionLabels';
import { NextRequest } from 'next/server';

export async function POST(req: NextRequest) {
  const userId = await getSessionUserId();
  if (!await isBgConfigured(userId ?? null)) return new Response('BuyingGroup not configured', { status: 400 });
  const { dealKey, itemKey } = await req.json() as { dealKey: string; itemKey: string };
  if (!dealKey || !itemKey) return new Response('dealKey and itemKey required', { status: 400 });
  try {
    const token = await getBgAccessToken(userId ?? null);
    const result = await saveCommitment(token, dealKey, itemKey);
    await recordGroupAction({
      userId: userId ?? null, group: 'BG', action: 'save_commitment', source: 'manual', result: 'ok',
      summary: 'commitment saved', detail: { dealKey, itemKey },
    });
    return Response.json(result);
  } catch (e) {
    await recordGroupAction({
      userId: userId ?? null, group: 'BG', action: 'save_commitment', source: 'manual', ...groupActionOutcome(e),
      summary: 'commitment save failed', detail: { dealKey, itemKey },
    });
    return new Response(String(e), { status: 502 });
  }
}

export async function DELETE(req: NextRequest) {
  const userId = await getSessionUserId();
  if (!await isBgConfigured(userId ?? null)) return new Response('BuyingGroup not configured', { status: 400 });
  const { dealKey, itemKey } = await req.json() as { dealKey: string; itemKey: string };
  if (!dealKey || !itemKey) return new Response('dealKey and itemKey required', { status: 400 });
  try {
    const token = await getBgAccessToken(userId ?? null);
    const result = await editCommitment(token, dealKey, itemKey, 0);
    await recordGroupAction({
      userId: userId ?? null, group: 'BG', action: 'edit_commitment', source: 'manual', result: 'ok',
      summary: 'commitment set to qty 0', detail: { dealKey, itemKey, quantity: 0 },
    });
    return Response.json(result);
  } catch (e) {
    await recordGroupAction({
      userId: userId ?? null, group: 'BG', action: 'edit_commitment', source: 'manual', ...groupActionOutcome(e),
      summary: 'commitment edit failed', detail: { dealKey, itemKey, quantity: 0 },
    });
    return new Response(String(e), { status: 502 });
  }
}
