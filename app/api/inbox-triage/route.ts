import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { promptJobsEnv } from '@/lib/promptJobs';
import { TRIAGE_KEY } from '@/lib/inboxTriageRun';
import { AUTO_KEY, autoIsOn, loadSharedDomains } from '@/lib/inboxTriageAuto';
import { safeIgnoreRule } from '@/lib/inboxTriage';
import { CROSSCHECK_ESCALATE_KEY, CROSSCHECK_KEY } from '@/lib/emailCrossCheck';
import { backfillCrossChecks } from '@/lib/emailCrossCheckRun';
import { cloudflareCreds } from '@/lib/emailCreds';
import { NextRequest } from 'next/server';

function parseFields(s: string | null): Record<string, string> {
  try {
    const v = JSON.parse(s ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

const bad = (msg: string) => Response.json({ error: msg }, { status: 400 });
const DECISIONS: Record<string, string> = { keep: 'kept', needs_parser: 'needs_parser', dismiss: 'dismissed' };

// Undecided review rows and rows queued for a parser: the work left for an assistant or a developer.
const PENDING_WHERE = { OR: [{ decision: null, status: 'done', recommend: 'review' }, { decision: 'needs_parser' }] };

export async function GET(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return new Response('Unauthorized', { status: 401 });

    if (req.nextUrl.searchParams.get('pending') === '1') {
      const rows = await prisma.inboxTriage.findMany({ where: PENDING_WHERE, orderBy: { createdAt: 'asc' } });
      return Response.json({
        rows: rows.map(r => ({ id: r.id, subject: r.subject, receivedAt: r.receivedAt, category: r.category, reason: r.reason, decision: r.decision, fields: parseFields(r.fields) })),
      });
    }

    const [ccOn, ccEscalate, ccCounts, ccMismatches] = await Promise.all([
      getSetting(null, CROSSCHECK_KEY),
      getSetting(null, CROSSCHECK_ESCALATE_KEY),
      prisma.emailCrossCheck.groupBy({ by: ['status', 'verdict'], _count: { _all: true } }),
      prisma.emailCrossCheck.findMany({ where: { verdict: 'mismatch' }, orderBy: { updatedAt: 'desc' }, take: 50, select: { id: true, subject: true, fromDomain: true, fields: true, model: true, answeredBy: true, latencyMs: true, escalatedAt: true, updatedAt: true } }),
    ]);
    const [setting, autoSetting, found, rules, shared] = await Promise.all([
      getSetting(null, TRIAGE_KEY),
      getSetting(null, AUTO_KEY),
      // Undecided first (null decision sorts first in SQLite ascending), then newest.
      prisma.inboxTriage.findMany({ orderBy: [{ decision: 'asc' }, { createdAt: 'desc' }], take: 100 }),
      prisma.inboxIgnoreRule.findMany({ orderBy: { createdAt: 'desc' } }),
      loadSharedDomains(),
    ]);
    return Response.json({
      enabled: setting?.value === 'on',
      autoEnabled: autoIsOn(autoSetting?.value),
      configured: promptJobsEnv() !== null,
      // The rule "Ignore sender" would create (the same check as the POST), or null when there is no safe one.
      rows: found.map(r => ({ ...r, fields: parseFields(r.fields), ignoreRule: safeIgnoreRule(r, shared) })),
      rules,
      // Cross-check of imported mail (lib/emailCrossCheckRun.ts): counts and the mismatches, newest first.
      crosscheck: {
        enabled: ccOn?.value === 'on',
        escalate: ccEscalate?.value === 'on',
        counts: ccCounts.map(c => ({ status: c.status, verdict: c.verdict, n: c._count._all })),
        mismatches: ccMismatches.map(r => ({ ...r, fields: parseFields(r.fields) })),
      },
    });
  } catch (e) {
    reportRouteFailure('app/api/inbox-triage/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const userId = await getSessionUserId();
    if (!userId) return new Response('Unauthorized', { status: 401 });

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('Bad request');
    const { action, id, ruleId, on } = body as Record<string, unknown>;

    if (action === 'toggle') {
      if (typeof on !== 'boolean') return bad('on must be true or false');
      await upsertSetting(null, TRIAGE_KEY, on ? 'on' : 'off');
      return Response.json({ ok: true });
    }

    if (action === 'toggle_auto') {
      if (typeof on !== 'boolean') return bad('on must be true or false');
      await upsertSetting(null, AUTO_KEY, on ? 'on' : 'off');
      return Response.json({ ok: true });
    }

    if (action === 'toggle_crosscheck' || action === 'toggle_crosscheck_escalate') {
      if (typeof on !== 'boolean') return bad('on must be true or false');
      await upsertSetting(null, action === 'toggle_crosscheck' ? CROSSCHECK_KEY : CROSSCHECK_ESCALATE_KEY, on ? 'on' : 'off');
      return Response.json({ ok: true });
    }

    // Queues a check for mail from the last 7 days in the inbox and its archive. At most 60 new rows a call; call again while remaining is true.
    if (action === 'crosscheck_backfill') {
      const cf = await cloudflareCreds();
      if (!cf) return Response.json({ error: 'mail worker not configured' }, { status: 409 });
      return Response.json({ ok: true, ...(await backfillCrossChecks(cf)) });
    }

    if (action === 'delete_rule') {
      if (typeof ruleId !== 'number' || !Number.isInteger(ruleId)) return bad('ruleId required');
      await prisma.inboxIgnoreRule.deleteMany({ where: { id: ruleId } });
      return Response.json({ ok: true });
    }

    const isRowAction = action === 'ignore_sender' || action === 'retry' || (typeof action === 'string' && Object.hasOwn(DECISIONS, action));
    if (!isRowAction) return bad('Unknown action');
    if (typeof id !== 'number' || !Number.isInteger(id)) return bad('id required');
    const row = await prisma.inboxTriage.findUnique({ where: { id } });
    if (!row) return Response.json({ error: 'Not found' }, { status: 404 });

    if (action === 'retry') {
      // The row stays, marked "retry"; the next run fetches the message by its id and submits it again.
      if (row.decision === 'dismissed') return bad('A dismissed row cannot be retried');
      if (row.status !== 'failed') return bad('Only a failed row can be retried');
      await prisma.inboxTriage.update({
        where: { id },
        data: { status: 'retry', jobId: null, error: null, category: null, recommend: null, reason: null, ingestKind: null, fields: null, answeredBy: null, ruleFromDomain: null, ruleSubject: null },
      });
      return Response.json({ ok: true });
    }

    let decision = DECISIONS[action as string];
    if (action === 'ignore_sender') {
      decision = 'ignored';
      // The model's domain came from the mail body, so it may only narrow the rule, never widen it.
      const rule = safeIgnoreRule(row, await loadSharedDomains());
      if (!rule) return bad('No safe rule to ignore this sender (its domain also sends mail the app uses, or there is no usable subject)');
      const same = await prisma.inboxIgnoreRule.findFirst({ where: { fromDomain: rule.fromDomain, subjectContains: rule.subjectContains } });
      if (!same) await prisma.inboxIgnoreRule.create({ data: { fromDomain: rule.fromDomain, subjectContains: rule.subjectContains } });
    }
    await prisma.inboxTriage.update({ where: { id }, data: { decision, decidedAt: new Date(), decidedBy: 'manual' } });
    return Response.json({ ok: true });
  } catch (e) {
    reportRouteFailure('app/api/inbox-triage/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
