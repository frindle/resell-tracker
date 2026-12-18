import { NextRequest } from 'next/server';
import { getSessionUserId } from '@/lib/auth';
import { resolveExtensionUserId } from '@/lib/extensionAuth';
import { MAX_RESULT_BODY_CHARS, dispatchPlanResult, parsePlanResult, readTextCapped } from '@/lib/planResult';
import { PLAN_RESULT_HANDLERS } from '@/lib/planResultHandlers';

export const dynamic = 'force-dynamic';

// The generic result post of a format-2 plan: { commandId, plan, planVersion, data, files }. The handler for the
// plan name (lib/planResultHandlers.ts) saves it. Neither the files nor the data are logged.
export async function POST(req: NextRequest) {
  try {
    const userId = resolveExtensionUserId(req, await getSessionUserId());
    if (userId == null) return Response.json({ error: 'unauthorized' }, { status: 401 });
    const text = await readTextCapped(req, MAX_RESULT_BODY_CHARS);
    if (text == null) return Response.json({ error: 'body too large' }, { status: 413 });
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { /* checked below */ }
    const check = parsePlanResult(body);
    if (!check.ok) return Response.json({ error: check.error }, { status: 400 });
    const answer = await dispatchPlanResult(PLAN_RESULT_HANDLERS, userId, check.value);
    // The refusal reason is a fixed phrase (never page data), so a failed plan post can be traced.
    if (answer.status >= 400) console.error('[plan-result] refused', check.value.plan, answer.status, String((answer.json as { error?: unknown }).error).slice(0, 80));
    return Response.json(answer.json, { status: answer.status });
  } catch (e) {
    console.error('[plan-result] failed:', String(e).slice(0, 200));
    return Response.json({ error: 'failed' }, { status: 500 });
  }
}
