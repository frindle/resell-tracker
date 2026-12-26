import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { COSTCO_RECEIPT_MAX_TEXT } from '@/lib/costcoReceiptPage';
import { recordCostcoReceipt } from '@/lib/costcoReceiptCapture';

export const dynamic = 'force-dynamic';

// The costcoReceipts plan posts the visible text of each warehouse receipt it opened. The text is never logged. A text with
// no whole receipt still answers ok: an error would end the plan before the next receipt.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const body = await req.json().catch(() => null) as { text?: unknown } | null;
    if (typeof body?.text !== 'string' || !body.text) return Response.json({ error: 'text required' }, { status: 400 });
    if (body.text.length > COSTCO_RECEIPT_MAX_TEXT) return Response.json({ error: 'text too long' }, { status: 413 });
    const result = await recordCostcoReceipt(userId, body.text);
    console.log(`[costco-receipt] ${result}`);
    return Response.json({ ok: true, result });
  } catch (e) {
    reportRouteFailure('app/api/extension/costco-receipt/route.ts', e);
    console.error('[costco-receipt] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'server error' }, { status: 500 });
  }
}
