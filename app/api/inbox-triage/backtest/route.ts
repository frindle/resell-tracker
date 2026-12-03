import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { isOwner } from '@/lib/owner';
import { cloudflareCreds } from '@/lib/emailCreds';
import { fetchCloudflareRawChecked } from '@/lib/emailCloudflare';
import { promptJobsEnv, submitPromptJob, getPromptJob } from '@/lib/promptJobs';
import { prepare, redactTerms } from '@/lib/inboxTriageRun';
import { runBacktest } from '@/lib/triageBacktest';

export const dynamic = 'force-dynamic';
export const maxDuration = 900;

// Owner-only, read-only back-test of the paid triage model on past rows (lib/triageBacktest.ts). Writes no triage rows
// and returns ids and enums only. Body (all optional): { limit: number (default 120), timeoutSec: number (default 600) }.
export async function POST(req: NextRequest) {
  const uid = await getSessionUserId();
  if (uid == null) return Response.json({ error: 'not authenticated' }, { status: 401 });
  if (!(await isOwner(uid))) return Response.json({ error: 'only the tracker owner can run the back-test' }, { status: 403 });
  const body = (await req.json().catch(() => ({}))) as { limit?: unknown; timeoutSec?: unknown };
  const limit = typeof body.limit === 'number' && body.limit > 0 ? Math.min(Math.floor(body.limit), 500) : 120;
  const timeoutSec = typeof body.timeoutSec === 'number' && body.timeoutSec > 0 ? Math.min(body.timeoutSec, 850) : 600;
  const env = promptJobsEnv();
  const cf = await cloudflareCreds();
  if (!env || !cf) return Response.json({ error: 'queue or mail worker not configured' }, { status: 409 });
  const rows = await prisma.inboxTriage.findMany({ where: { status: 'done' }, select: { id: true, messageId: true, recommend: true, createdAt: true } });
  const terms = await redactTerms();
  const result = await runBacktest(rows, {
    fetchRaw: id => fetchCloudflareRawChecked(cf, id),
    prepare: (raw, messageId) => prepare(raw, messageId, terms),
    submit: r => submitPromptJob(env, r),
    get: id => getPromptJob(env, id),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    now: () => Date.now(),
  }, { limit, timeoutMs: timeoutSec * 1000 });
  return Response.json(result);
}
