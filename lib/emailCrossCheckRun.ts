import type { Prisma } from '@/app/generated/prisma/client';
import { prisma, getSetting } from '@/lib/db';
import { fetchCloudflareRawChecked, listCloudflareMessages, type CloudflareCreds, type InboxArea } from '@/lib/emailCloudflare';
import { parseRawOrderEmail } from '@/lib/emailMessage';
import { prepare, redactTerms } from '@/lib/inboxTriageRun';
import { cutChars, redactForTriage, triageGroup, safeIngestKind } from '@/lib/inboxTriage';
import { promptJobsEnv, submitPromptJob, getPromptJob, answeredBy } from '@/lib/promptJobs';
import { CROSSCHECK_SIGNAL, escalationEnv, reportTriageNeedsParser, type TriageMail } from '@/lib/escalation';
import {
  ACTED_KINDS, CROSSCHECK_ESCALATE_KEY, CROSSCHECK_GIVE_UP_MS, CROSSCHECK_KEY, buildCrossCheckRequest, compareExtraction,
  maskOrderNumber, parseExtraction, snapshotOf, submitFailure, type ImporterSnapshot,
} from '@/lib/emailCrossCheck';
import { simpleParser } from 'mailparser';
import { htmlToText, plainTextWithMarkup } from '@/lib/emailParse';

// Runs after the order import, with its own time budget so a down queue never delays an import. It reads each message the
// importer acted on once (a row per message), has a local model extract what the email says, and records how that compares to
// what the importer read. It never changes an order and never uses the paid fallback. Logs row ids and statuses only.

const log = (m: string) => console.log('[email-crosscheck] %s', m);
const parseJson = <T>(s: string | null): T | null => { try { return s ? (JSON.parse(s) as T) : null; } catch { return null; } };

export type Candidate = { id: string; snapshot: ImporterSnapshot; subject: string; fromDomain: string };

export async function crossCheckOn(): Promise<boolean> {
  return (await getSetting(null, CROSSCHECK_KEY))?.value === 'on';
}

/** Queues rows for messages not seen before. Safe to repeat; never throws. Returns how many were new. */
export async function enqueueCrossChecks(items: readonly Candidate[]): Promise<number> {
  let n = 0;
  for (const c of items) {
    try {
      const old = await prisma.emailCrossCheck.findUnique({ where: { messageId: c.id }, select: { id: true } });
      if (old) continue;
      await prisma.emailCrossCheck.create({ data: { messageId: c.id, fromDomain: c.fromDomain, subject: cutChars(c.subject, 200), status: 'retry', snapshot: JSON.stringify(c.snapshot) } });
      n++;
    } catch (e) {
      console.error('[email-crosscheck] enqueue failed:', String(e).slice(0, 160));
    }
  }
  return n;
}

// A message the importer acted on is in the inbox or, once imported, in the 7-day archive.
async function fetchRaw(cf: CloudflareCreds, id: string): Promise<Buffer | null> {
  return (await fetchCloudflareRawChecked(cf, id)) ?? (await fetchCloudflareRawChecked(cf, id, fetch, '/archive'));
}

/**
 * Backfill: queues a check for each message from the last 7 days still in the inbox or its archive that the importer reads as an
 * order mail (it is re-read here, since the importer's own reading is not kept for old mail). At most `cap` new rows per call; call again for more.
 */
export async function backfillCrossChecks(cf: CloudflareCreds, cap = 60, budgetMs = 25_000): Promise<{ listed: number; queued: number; remaining: boolean }> {
  const deadline = Date.now() + budgetMs;
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const listed: { id: string; area: InboxArea }[] = [];
  for (const area of ['/messages', '/archive'] as InboxArea[]) {
    for (const m of await listCloudflareMessages(cf, fetch, area)) {
      const t = Date.parse(m.receivedAt);
      if (!Number.isFinite(t) || t >= since) listed.push({ id: m.id, area });
    }
  }
  const have = new Set((await prisma.emailCrossCheck.findMany({ where: { messageId: { in: listed.map(l => l.id) } }, select: { messageId: true } })).map(r => r.messageId));
  const todo = listed.filter(l => !have.has(l.id));
  let queued = 0;
  let i = 0;
  for (; i < todo.length && queued < cap && Date.now() < deadline; i++) {
    const { id, area } = todo[i];
    try {
      const raw = await fetchCloudflareRawChecked(cf, id, fetch, area);
      if (!raw) continue;
      const e = await parseRawOrderEmail(raw, id);
      if (!e || !ACTED_KINDS.has(e.kind) || !e.orderNumber) continue;
      queued += await enqueueCrossChecks([{ id, snapshot: snapshotOf(e), subject: e.subject, fromDomain: '' }]);
    } catch (err) {
      console.error('[email-crosscheck] backfill read failed:', String((err as { status?: unknown } | null)?.status ?? err).slice(0, 80));
      break;
    }
  }
  return { listed: listed.length, queued, remaining: i < todo.length };
}

type Opts = { maxSubmit: number; maxPoll: number; budgetMs: number };

export async function runEmailCrossCheck(cf: CloudflareCreds, opts: Opts = { maxSubmit: 10, maxPoll: 20, budgetMs: 30_000 }): Promise<void> {
  const deadline = Date.now() + opts.budgetMs;
  const spent = () => Date.now() >= deadline;
  // Rows the model never answered, and rows that kept failing to submit, all at once: nothing in them is worth a request to a dead queue.
  const cutoff = new Date(Date.now() - CROSSCHECK_GIVE_UP_MS);
  const stale = await prisma.emailCrossCheck.updateMany({ where: { status: { in: ['pending', 'retry'] }, createdAt: { lt: cutoff } }, data: { status: 'failed', error: 'timeout' } });
  if (stale.count) log(`${stale.count} timed out`);

  // Switched off: nothing new is sent, rows already out are still read.
  const on = await crossCheckOn();
  const env = promptJobsEnv();
  if (!env) return;

  if (on) {
    const work = await prisma.emailCrossCheck.findMany({ where: { status: 'retry' }, orderBy: { createdAt: 'asc' }, take: opts.maxSubmit });
    let terms: string[] | null = null;
    try {
      terms = await redactTerms();
    } catch (e) {
      console.error('[email-crosscheck] could not read the names to redact:', String(e).slice(0, 160));
    }
    for (const row of terms ? work : []) {
      if (spent()) break;
      const park = async (error: string, status: 'retry' | 'failed') => {
        await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status, error, attempts: { increment: 1 } } });
      };
      let raw: Buffer | null;
      try {
        raw = await fetchRaw(cf, row.messageId);
      } catch (e) {
        console.error('[email-crosscheck] %s fetch failed:', row.id, String((e as { status?: unknown } | null)?.status ?? e).slice(0, 80));
        break; // a busy worker says nothing about this message
      }
      if (!raw) { await park('not found', 'failed'); log(`${row.id} failed`); continue; }
      const snap = parseJson<ImporterSnapshot>(row.snapshot);
      if (!snap) { await park('bad snapshot', 'failed'); continue; }
      let text: string;
      try {
        const p = await prepare(raw, row.messageId, terms!);
        text = redactForTriage({ fromDomain: p.domain, subject: maskOrderNumber(p.subject, snap.orderNumber), text: maskOrderNumber(p.body, snap.orderNumber) }, terms!);
      } catch {
        await park('unreadable', 'failed');
        continue;
      }
      try {
        const job = await submitPromptJob(env, buildCrossCheckRequest(row.messageId, text));
        await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status: 'pending', jobId: job.id, error: null, submittedAt: new Date(), attempts: { increment: 1 } } });
        log(`${row.id} submitted`);
      } catch (e) {
        const out = submitFailure(row, e, Date.now());
        await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status: out.status, error: out.error, attempts: out.attempts } });
        console.error('[email-crosscheck] %s submit %s:', row.id, out.status, out.error);
        if (out.stop) break;
      }
    }
  }

  const pending = await prisma.emailCrossCheck.findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, take: opts.maxPoll });
  for (const row of pending) {
    if (spent()) break;
    try {
      const fail = async (error: string) => { await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status: 'failed', error } }); log(`${row.id} failed`); };
      if (!row.jobId) { await fail('no job'); continue; }
      let job;
      try {
        job = await getPromptJob(env, row.jobId);
      } catch (e) {
        if ((e as { status?: unknown } | null)?.status === 404) await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status: 'retry', jobId: null, error: 'job lost' } });
        else break; // the queue is down or slow: stop for this run
        continue;
      }
      if (job.status === 'done') {
        const x = parseExtraction(job.result);
        const snap = parseJson<ImporterSnapshot>(row.snapshot);
        if (!x || !snap) { await fail('bad answer'); continue; }
        const c = compareExtraction(snap, x);
        await prisma.emailCrossCheck.update({
          where: { id: row.id },
          data: {
            status: 'done', error: null, extraction: JSON.stringify(x), fields: JSON.stringify(c.fields), verdict: c.verdict, model: job.model?.slice(0, 80) ?? null,
            answeredBy: answeredBy(job), latencyMs: row.submittedAt ? Date.now() - row.submittedAt.getTime() : null,
          },
        });
        log(`${row.id} done ${c.verdict}`);
      } else if (job.status === 'failed') {
        await prisma.emailCrossCheck.update({ where: { id: row.id }, data: { status: row.attempts >= 3 ? 'failed' : 'retry', jobId: null, error: (job.error ?? 'failed').slice(0, 100) } });
      }
    } catch (e) {
      console.error('[email-crosscheck] poll failed:', String(e).slice(0, 160));
    }
  }

  if (await getSetting(null, CROSSCHECK_ESCALATE_KEY).then(s => s?.value === 'on')) await reportMismatches(cf, spent);
}

const laDay = (d: Date): string => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

// Each mismatch is reported once (signal email-crosscheck-mismatch): the subject and body as a shape only (lib/escalation.ts).
// Does nothing, and sets nothing, unless the escalation env is set. A fetch or queue error ends the step for this run.
async function reportMismatches(cf: CloudflareCreds, spent: () => boolean): Promise<void> {
  const env = escalationEnv();
  if (!env.url || !env.token || !env.repo) return;
  try {
    const where: Prisma.EmailCrossCheckWhereInput = { status: 'done', verdict: 'mismatch', escalatedAt: null };
    const rows = await prisma.emailCrossCheck.findMany({ where, orderBy: { id: 'asc' }, take: 5 });
    const items: TriageMail[] = [];
    for (const row of rows) {
      if (spent()) break;
      let subject = row.subject;
      let body = '';
      try {
        const raw = await fetchRaw(cf, row.messageId);
        if (raw) {
          const p = await simpleParser(raw);
          const html = typeof p.html === 'string' ? p.html : '';
          subject = p.subject ?? subject;
          body = plainTextWithMarkup(p.text ?? '') || (html ? htmlToText(html) : '');
        }
      } catch (e) {
        console.error('[email-crosscheck] %s report fetch failed:', row.id, String((e as { status?: unknown } | null)?.status ?? e).slice(0, 80));
        break;
      }
      const snap = parseJson<ImporterSnapshot>(row.snapshot);
      items.push({ rowId: row.id, messageId: row.messageId, subject, body, group: triageGroup(snap?.platform?.toLowerCase(), null), day: laDay(row.createdAt), kind: safeIngestKind(snap?.kind) });
    }
    if (!items.length) return;
    const { lines, doneRowIds } = await reportTriageNeedsParser(items, 'order-email', env, fetch, CROSSCHECK_SIGNAL);
    for (const l of lines) console.log(l);
    if (doneRowIds.length) await prisma.emailCrossCheck.updateMany({ where: { id: { in: doneRowIds } }, data: { escalatedAt: new Date() } });
  } catch (e) {
    console.error('[email-crosscheck] report failed:', String(e).slice(0, 160));
  }
}
