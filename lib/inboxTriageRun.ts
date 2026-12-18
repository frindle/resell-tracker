import { simpleParser } from 'mailparser';
import type { Prisma } from '@/app/generated/prisma/client';
import { prisma, getSetting } from '@/lib/db';
import { fetchCloudflareRawChecked, listCloudflareMessages, type CloudflareCreds, type ParsedCache } from '@/lib/emailCloudflare';
import { htmlToText, plainTextWithMarkup } from '@/lib/emailParse';
import { autoBackfill, autoHandle, autoIsOn, rememberRecognizedDomains, AUTO_KEY, TRIAGE_KEY } from '@/lib/inboxTriageAuto';
import { promptJobsEnv, submitPromptJob, getPromptJob, answeredBy } from '@/lib/promptJobs';
import { TRIAGE_SYSTEM, cutChars, findIgnoreRule, guardRefund, parseTriageResult, recognizedIds, redactForTriage, safeIngestKind, senderDomain, submitStep, triageCandidates, triageGroup, triageMatched, triageRef, reviewReportCutoff, handledByGiftIngest } from '@/lib/inboxTriage';
import { escalationEnv, reportTriageNeedsParser, TRIAGE_REVIEW_SIGNAL, TRIAGE_SIGNAL, type TriageMail } from '@/lib/escalation';
import { groupOf } from '@/lib/emailMessage';
import { handleKnownMail } from '@/lib/inboxKnownMailRun';

// Judges each message once, redacted, with the home lab's local model (lib/promptJobs.ts): mail the app did not
// recognize, mail it matched but reads nothing from (dataUnused, which includes refunds the import only holds), cancel
// emails it did not apply (heldCancel) and a store's questions (heldAsk). A refund, a held cancel or a question is never
// dismissed on the model's word (guardRefund). The
// answer is stored (/import?tab=triage) and, unless inbox_triage_auto is off, decided here (lib/inboxTriageAuto.ts): ignore
// answers are dismissed, ingest answers queued for a parser, review answers wait for an assistant.
// Off unless the global setting inbox_triage is "on" and the queue is configured. Ignore rules apply here only:
// the importer never reads them. It never deletes, moves or imports mail (an ignored mail ages out of the inbox
// on its own 7-day expiry), and logs only row ids and statuses, never a subject or text.
// Rows decided needs_parser are reported once to the escalation queue (shapes only, see reportNeedsParser), when
// ESCALATION_QUEUE_URL, ESCALATION_QUEUE_TOKEN and ESCALATION_REPO are set.

export { TRIAGE_KEY };
const GIVE_UP_MS = 48 * 60 * 60 * 1000;

// Everything here shares one time budget, so a queue that is down or slow cannot hold up the mail import.
type Opts = { maxSubmit: number; maxPoll: number; budgetMs: number };

type PromptReq = Parameters<typeof submitPromptJob>[1];
export type Prepared = { base: { fromDomain: string; subject: string; receivedAt: Date | null }; domain: string; subject: string; /** The unredacted text: for local handling only, it never leaves. */ body: string; req: PromptReq };

// The account's own names and saved address rules: removed from every message before it leaves. Throws when they cannot be read.
export async function redactTerms(): Promise<string[]> {
  const [users, shipping, blocked] = await Promise.all([
    prisma.user.findMany({ select: { name: true } }),
    prisma.shippingRule.findMany({ select: { pattern: true } }),
    prisma.blockedAddress.findMany({ select: { pattern: true } }),
  ]);
  const names = users.map(u => u.name);
  return [...names, ...names.flatMap(n => n.split(/\s+/)), ...shipping.map(r => r.pattern), ...blocked.map(r => r.pattern)];
}

// Parse and redact one fetched message. Throws when it cannot be read.
export async function prepare(raw: Buffer, id: string, terms: readonly string[], matched?: { platform: string; kind: string }): Promise<Prepared> {
  const parsed = await simpleParser(raw);
  const subject = parsed.subject ?? '';
  // The address, not the display text: "service@paypal.com" <x@evil.example> is evil.example.
  const domain = senderDomain(parsed.from?.value?.[0]?.address ?? '');
  const receivedAt = parsed.date && !Number.isNaN(parsed.date.getTime()) ? parsed.date : null;
  const html = typeof parsed.html === 'string' ? parsed.html : '';
  const text = plainTextWithMarkup(parsed.text ?? '') || (html ? htmlToText(html) : '');
  return {
    base: { fromDomain: domain, subject: cutChars(subject, 200), receivedAt }, domain, subject, body: text,
    req: { app: 'resell', ref: triageRef(id), system: TRIAGE_SYSTEM, text: redactForTriage({ fromDomain: domain, subject, text, matchedPlatform: matched?.platform, matchedKind: matched?.kind }, terms), json: true, max_tokens: 600,
      // Local model first; the queue calls the paid model only when the local answer failed, lacks a key, or says "review".
      fallback: 'paid', required: ['category', 'recommend', 'reason'], escalate_if: { key: 'recommend', in: ['review'] } },
  };
}

// A row that says why the message got no answer, so it shows in the list and the buttons work. Never throws.
async function recordFailed(id: string, error: string): Promise<void> {
  try {
    await prisma.inboxTriage.upsert({
      where: { messageId: id },
      create: { messageId: id, fromDomain: '', subject: '', status: 'failed', error },
      update: { status: 'failed', error },
    });
  } catch (e) {
    console.error(`[inbox-triage] ${triageRef(id)} could not record failure:`, String(e).slice(0, 160));
  }
}

export async function runInboxTriage(cf: CloudflareCreds, cache: ParsedCache, opts: Opts = { maxSubmit: 10, maxPoll: 20, budgetMs: 60_000 }): Promise<void> {
  // Rows the model never answered, all at once: nothing in them is worth a request to a dead queue.
  const failStale = async () => {
    const r = await prisma.inboxTriage.updateMany({
      where: { status: 'pending', createdAt: { lt: new Date(Date.now() - GIVE_UP_MS) } },
      data: { status: 'failed', error: 'timeout' },
    });
    if (r.count) console.log(`[inbox-triage] ${r.count} timed out`);
  };

  // Switched off: nothing new is sent and no retry is processed, but rows already out still get their answer or time out.
  const on = (await getSetting(null, TRIAGE_KEY))?.value === 'on';
  const auto = on && autoIsOn((await getSetting(null, AUTO_KEY))?.value);
  // Remember which sender domains carry mail the importer recognizes (a forwarder), so no domain-wide rule is made for them.
  if (on) {
    try {
      // Not the dataUnused rows: the importer matched them but reads nothing, so they say nothing about the sender being shared.
      const recognized = new Set(recognizedIds(cache));
      if (recognized.size) await rememberRecognizedDomains((await listCloudflareMessages(cf)).filter(m => recognized.has(m.id)).map(m => senderDomain(m.from)));
    } catch (e) {
      console.error('[inbox-triage] could not note recognized senders:', String(e).slice(0, 160));
    }
  }
  // Backfill: rows answered before auto handling existed, or while it was off.
  if (auto) await autoBackfill().catch(e => console.error('[inbox-triage] auto backfill failed:', String(e).slice(0, 160)));
  const env = promptJobsEnv();
  const deadline = Date.now() + opts.budgetMs;
  const spent = () => Date.now() >= deadline;
  if (!env) {
    await failStale().catch(e => console.error('[inbox-triage] stale sweep failed:', String(e).slice(0, 160)));
    await reportNeedsParser(cf, cache, spent);
    return;
  }

  // Submit: rows a person asked to retry first, then messages not seen before. Each message counts once against the cap, success or not.
  // Candidates: mail the importer did not recognize (null), mail it matched but reads nothing from (dataUnused, refunds included),
  // cancel emails it did not apply (heldCancel) and a store's questions (heldAsk).
  const unknown = on ? triageCandidates(cache) : [];
  const retry = on ? await prisma.inboxTriage.findMany({ where: { status: 'retry', decision: null }, orderBy: { createdAt: 'asc' }, take: opts.maxSubmit, select: { messageId: true } }) : [];
  const seen = new Set(unknown.length ? (await prisma.inboxTriage.findMany({ where: { messageId: { in: unknown } }, select: { messageId: true } })).map(r => r.messageId) : []);
  const work = [...retry.map(r => r.messageId), ...unknown.filter(id => !seen.has(id))];
  if (work.length) {
    const rules = await prisma.inboxIgnoreRule.findMany();
    // Without the account's own names a message must not go out, so a failure here skips the submit step.
    let terms: string[] | null = null;
    try {
      terms = await redactTerms();
    } catch (e) {
      console.error('[inbox-triage] could not read the names to redact:', String(e).slice(0, 160));
    }
    // The message the queue last refused in this run, with the status: the same refusal twice in a row parks both.
    let lastRejected: { id: string; status: number } | null = null;
    let attempts = 0;
    for (const id of terms ? work : []) {
      if (spent() || attempts++ >= opts.maxSubmit) break;
      let raw: Buffer | null;
      try {
        raw = await fetchCloudflareRawChecked(cf, id);
      } catch (e) {
        // A busy or unreachable worker (429, 5xx, connection reset) says nothing about this message: try again next run.
        console.error(`[inbox-triage] ${triageRef(id)} fetch failed:`, String((e as { status?: unknown } | null)?.status ?? e).slice(0, 160));
        break;
      }
      if (!raw) {
        console.error(`[inbox-triage] ${triageRef(id)} not found`);
        await recordFailed(id, 'not found');
        continue;
      }
      let prepared: Prepared;
      try {
        const cached = cache.get(id);
        prepared = await prepare(raw, id, terms ?? [], triageMatched(cached));
      } catch (e) {
        console.error(`[inbox-triage] ${triageRef(id)} unreadable:`, String(e).slice(0, 160));
        await recordFailed(id, 'unreadable');
        continue;
      }
      const { base, domain, subject, req, body } = prepared;

      // Mail with a known shape (tracking deadlines, CardCenter reservations, plain notices) is settled here, not sent to the model.
      if (auto) {
        try {
          if (await handleKnownMail(id, base, body)) continue;
        } catch (e) {
          console.error('[inbox-triage] %s known mail failed:', triageRef(id), String(e).slice(0, 160));
        }
      }

      try {
        const rule = findIgnoreRule(rules, domain, subject);
        if (rule) {
          const now = new Date();
          const data = { ...base, status: 'done', error: null, recommend: 'ignore', reason: 'Matched an ignore rule', decision: 'ignored', decidedAt: now, decidedBy: 'auto' };
          await prisma.inboxTriage.upsert({ where: { messageId: id }, create: { messageId: id, ...data }, update: data });
          await prisma.inboxIgnoreRule.update({ where: { id: rule.id }, data: { hits: { increment: 1 }, lastHitAt: now } });
          rule.hits += 1;
          continue;
        }
      } catch (e) {
        console.error(`[inbox-triage] ${triageRef(id)} rule write failed:`, String(e).slice(0, 160));
        continue;
      }

      let job;
      try {
        job = await submitPromptJob(env, req);
      } catch (e) {
        const { action, status } = submitStep(e, lastRejected?.status ?? null);
        // Log the error itself, not just the HTTP status: when the submit threw with no status (a network drop,
        // a timeout, a parse error) `status` is null and "submit failed: error" alone said nothing. `e` here is the
        // queue-submit failure, not email content, so it is safe to log. Keep the status too when there is one.
        console.error(`[inbox-triage] ${triageRef(id)} submit failed:`, status ?? 'no status', '—', String(e).slice(0, 200));
        // The queue itself is down, slow, rate limiting or refusing our token: every message would fail the same way. Next run.
        if (action === 'stop' || status === null) break;
        if (action === 'fail') {
          await recordFailed(id, `queue ${status}`);
          lastRejected = { id, status };
          continue;
        }
        // Two in a row refused the same way: the queue is likely misconfigured, not these messages. Keep both for a retry and stop.
        try {
          await prisma.inboxTriage.update({ where: { messageId: lastRejected!.id }, data: { status: 'retry', error: null } });
          const data = { ...base, status: 'retry', error: null };
          await prisma.inboxTriage.upsert({ where: { messageId: id }, create: { messageId: id, ...data }, update: data });
        } catch (we) {
          console.error(`[inbox-triage] ${triageRef(id)} could not park for retry:`, String(we).slice(0, 160));
        }
        break;
      }
      lastRejected = null;
      try {
        // createdAt is the time of this submit, so a retry of an old row is not timed out for its age.
        const data = { ...base, status: 'pending', error: null, jobId: job.id, createdAt: new Date() };
        const row = await prisma.inboxTriage.upsert({ where: { messageId: id }, create: { messageId: id, ...data }, update: data });
        console.log(`[inbox-triage] ${row.id} submitted`);
      } catch (e) {
        console.error(`[inbox-triage] ${triageRef(id)} row write failed:`, String(e).slice(0, 160));
      }
    }
  }

  // Poll.
  const pending = await prisma.inboxTriage.findMany({ where: { status: 'pending' }, orderBy: { createdAt: 'asc' }, take: opts.maxPoll });
  for (const row of pending) {
    if (spent()) break;
    try {
      const fail = async (error: string) => {
        await prisma.inboxTriage.update({ where: { id: row.id }, data: { status: 'failed', error } });
        console.log(`[inbox-triage] ${row.id} failed`);
      };
      const tooOld = Date.now() - row.createdAt.getTime() > GIVE_UP_MS;
      if (!row.jobId) { await fail('no job'); continue; }
      let job;
      try {
        job = await getPromptJob(env, row.jobId);
      } catch (e) {
        const status = (e as { status?: unknown } | null | undefined)?.status;
        if (status === 404) { await fail('job lost'); continue; }
        // Anything else means the queue is down or slow: each row would wait for the timeout too. Stop for this run.
        if (tooOld) await fail('timeout');
        break;
      }
      if (job.status === 'done') {
        const parsed = parseTriageResult(job.result);
        if (!parsed) { await fail('bad answer'); continue; }
        // The cache still holds the message while it is in the inbox; a refund is kept for review, never dismissed.
        const r = guardRefund(parsed, cache.get(row.messageId)?.kind);
        const done = await prisma.inboxTriage.update({
          where: { id: row.id },
          data: {
            status: 'done', error: null, category: r.category, recommend: r.recommend, reason: r.reason, ingestKind: r.ingestKind, answeredBy: answeredBy(job),
            fields: JSON.stringify(r.fields), ruleFromDomain: r.ignoreRule?.fromDomain ?? null, ruleSubject: r.ignoreRule?.subjectContains ?? null,
          },
        });
        console.log(`[inbox-triage] ${row.id} done`);
        if (auto) await autoHandle([done]).catch(e => console.error(`[inbox-triage] ${row.id} auto failed:`, String(e).slice(0, 160)));
      } else if (job.status === 'failed') {
        await fail((job.error ?? 'failed').slice(0, 100));
      } else if (tooOld) {
        await fail('timeout');
      }
    } catch (e) {
      console.error('[inbox-triage] poll failed:', String(e).slice(0, 160));
    }
  }
  // Also when the loop stopped early, so rows the queue never answered do not wait forever.
  await failStale().catch(e => console.error('[inbox-triage] stale sweep failed:', String(e).slice(0, 160)));
  // After the poll, so a row the auto path just queued for a parser is reported in the same run.
  await reportNeedsParser(cf, cache, spent);
  // Its own small query and cap, after needs_parser, so it never takes needs_parser's slots.
  await reportUndecidedReview(cf, cache, spent);
}

const laDay = (d: Date): string => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const REPORT_BATCH = 10;
const REVIEW_BATCH = 5;

// Every needs_parser row (auto or a person's click) is reported once to the escalation queue: shapes only (lib/escalation.ts).
// escalatedAt marks a row whose report the queue took or refused. Does nothing, and sets nothing, when the escalation env is
// unset. A fetch or queue error ends the step for this run and never fails the import. Logs counts and fixed names only.
async function reportNeedsParser(cf: CloudflareCreds, cache: ParsedCache, spent: () => boolean): Promise<void> {
  await reportRows(cf, cache, spent, { decision: 'needs_parser', escalatedAt: null }, REPORT_BATCH, TRIAGE_SIGNAL);
}

// Rows triage left at recommend=review with no decision for a day (a person or the paid fallback had their chance) go to the
// same queue with the signal triage-review, so a fix lane can write the handler. Same shapes-only path and escalatedAt mark.
async function reportUndecidedReview(cf: CloudflareCreds, cache: ParsedCache, spent: () => boolean): Promise<void> {
  const where = { status: 'done', recommend: 'review', decision: null, escalatedAt: null, updatedAt: { lte: reviewReportCutoff(new Date()) } };
  await reportRows(cf, cache, spent, where, REVIEW_BATCH, TRIAGE_REVIEW_SIGNAL);
}

async function reportRows(cf: CloudflareCreds, cache: ParsedCache, spent: () => boolean, where: Prisma.InboxTriageWhereInput, take: number, signal: string): Promise<void> {
  const env = escalationEnv();
  if (!env.url || !env.token || !env.repo) return;
  try {
    const rows = await prisma.inboxTriage.findMany({
      where,
      orderBy: { id: 'asc' },
      take,
      select: { id: true, messageId: true, subject: true, ingestKind: true, receivedAt: true, createdAt: true },
    });
    const items: TriageMail[] = [];
    const handled: number[] = [];
    for (const row of rows) {
      if (spent()) break;
      let subject = row.subject;
      let body = '';
      let buyingGroup: string | null = null;
      let from = '';
      let raw: Buffer | null;
      try {
        raw = await fetchCloudflareRawChecked(cf, row.messageId);
      } catch (e) {
        console.error(`[inbox-triage] ${row.id} report fetch failed:`, String((e as { status?: unknown } | null)?.status ?? e).slice(0, 160));
        break;
      }
      // Gone from the inbox: report from the stored subject only, with an empty body shape.
      if (raw) {
        try {
          const parsed = await simpleParser(raw);
          const html = typeof parsed.html === 'string' ? parsed.html : '';
          subject = parsed.subject ?? subject;
          body = plainTextWithMarkup(parsed.text ?? '') || (html ? htmlToText(html) : '');
          from = parsed.from?.value?.[0]?.address ?? '';
          buyingGroup = groupOf([from]);
        } catch {
          // unreadable: the stored subject is used
        }
      }
      // Another ingest path owns this mail: mark it reported without a report, so no fix lane gets it as a parser bug.
      if (handledByGiftIngest(from, subject)) { handled.push(row.id); continue; }
      const cached = cache.get(row.messageId);
      items.push({
        rowId: row.id, messageId: row.messageId, subject, body,
        group: triageGroup(cached ? cached.platform : null, buyingGroup),
        day: laDay(row.receivedAt ?? row.createdAt),
        kind: safeIngestKind(row.ingestKind),
      });
    }
    if (handled.length) await prisma.inboxTriage.updateMany({ where: { id: { in: handled } }, data: { escalatedAt: new Date() } });
    if (!items.length) return;
    const { lines, doneRowIds } = await reportTriageNeedsParser(items, 'order-email', env, fetch, signal);
    for (const line of lines) console.log(line);
    if (doneRowIds.length) await prisma.inboxTriage.updateMany({ where: { id: { in: doneRowIds } }, data: { escalatedAt: new Date() } });
  } catch (e) {
    console.error(`[inbox-triage] ${signal} report failed:`, String(e).slice(0, 160));
  }
}
