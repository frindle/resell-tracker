import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { saveAmazonReturnLabel } from '@/lib/amazonReturnLabelSave';

export const dynamic = 'force-dynamic';

// The extension posts the images of an Amazon return label it opened (the built-in runner; the amazonReturnLabel
// plan posts to /api/extension/plan-result and reaches the same save code). Neither the images nor the ids are logged.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const answer = await saveAmazonReturnLabel(userId, await req.json().catch(() => null));
    return Response.json(answer.json, { status: answer.status });
  } catch (e) {
    reportRouteFailure('app/api/extension/return-label/route.ts', e);
    console.error('[return-label] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
