import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { cloudflareCreds } from '@/lib/emailCreds';
import { fetchCloudflareRawChecked } from '@/lib/emailCloudflare';
import { prepare, redactTerms } from '@/lib/inboxTriageRun';
import { NextRequest } from 'next/server';

// The same redacted text the model saw for one row, so a developer can write a parser without reading raw mail.
// The message is fetched again (nothing raw is stored) and redacted by the same code; it is never changed or deleted.
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return new Response('Unauthorized', { status: 401 });

    const id = Number((await ctx.params).id);
    if (!Number.isInteger(id)) return Response.json({ error: 'Bad id' }, { status: 400 });
    const row = await prisma.inboxTriage.findUnique({ where: { id }, select: { messageId: true } });
    if (!row) return Response.json({ error: 'Not found' }, { status: 404 });

    const cf = await cloudflareCreds();
    if (!cf) return Response.json({ error: 'The mail inbox is not configured, so the message cannot be fetched.' }, { status: 404 });
    let raw: Buffer | null;
    try {
      raw = (await fetchCloudflareRawChecked(cf, row.messageId)) ?? (await fetchCloudflareRawChecked(cf, row.messageId, fetch, '/archive'));
    } catch {
      return Response.json({ error: 'The mail inbox could not be reached; try again later.' }, { status: 502 });
    }
    if (!raw) return Response.json({ error: 'The original message is no longer in the inbox, so its text can no longer be shown.' }, { status: 404 });

    const { req } = await prepare(raw, row.messageId, await redactTerms());
    return new Response(req.text, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  } catch (e) {
    reportRouteFailure('app/api/inbox-triage/[id]/text/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
