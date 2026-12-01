import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { normalizeDomain, planAutoTriage, type AutoRow } from '@/lib/inboxTriage';

// Inbox triage decides by itself (see planAutoTriage): ignore answers are dismissed, ingest answers are queued as
// "needs_parser" for a developer, review answers wait for an assistant. It never deletes, moves or imports mail.

export const TRIAGE_KEY = 'inbox_triage';
export const AUTO_KEY = 'inbox_triage_auto';
const SEEN_KEY = 'inbox_triage_recognized_domains';
const SEEN_MAX = 200;

/** Auto handling is on unless it was switched off; it only runs while triage itself is on. */
export const autoIsOn = (value: string | null | undefined): boolean => value !== 'off';

/** Sender domains of mail the importer recognized, as remembered from earlier runs. */
async function recognizedDomains(): Promise<string[]> {
  try {
    const v = JSON.parse((await getSetting(null, SEEN_KEY))?.value ?? '[]');
    return Array.isArray(v) ? v.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

/** Remember the sender domains of mail the importer recognized (the mail leaves the inbox, the domain stays shared). */
export async function rememberRecognizedDomains(domains: Iterable<string>): Promise<void> {
  const fresh = [...new Set([...domains].map(normalizeDomain).filter(Boolean))];
  if (!fresh.length) return;
  const old = await recognizedDomains();
  const merged = [...new Set([...old, ...fresh])].slice(-SEEN_MAX);
  if (merged.length === old.length && merged.every((d, i) => d === old[i])) return;
  await upsertSetting(null, SEEN_KEY, JSON.stringify(merged));
}

/** Domains that carry mail the importer recognizes or ingests: remembered recognized senders, and the senders of rows that were ingest or kept. */
export async function loadSharedDomains(): Promise<string[]> {
  const rows = await prisma.inboxTriage.findMany({
    where: { OR: [{ recommend: 'ingest' }, { decision: { in: ['kept', 'needs_parser'] } }] },
    select: { fromDomain: true },
    distinct: ['fromDomain'],
  });
  return [...new Set([...(await recognizedDomains()), ...rows.map(r => normalizeDomain(r.fromDomain)).filter(Boolean)])];
}

/** Apply the auto rules to these rows (undecided and answered ones only). Safe to run again: decided rows and existing rules are skipped. */
export async function autoHandle(rows: readonly AutoRow[]): Promise<{ dismissed: number; queued: number; rules: number }> {
  const [existing, shared] = await Promise.all([prisma.inboxIgnoreRule.findMany({ select: { fromDomain: true, subjectContains: true } }), loadSharedDomains()]);
  const plan = planAutoTriage(rows, existing, shared);
  const now = new Date();
  let dismissed = 0;
  let queued = 0;
  for (const d of plan.decisions) {
    // decision: null in the filter keeps a person's click that landed meanwhile.
    const r = await prisma.inboxTriage.updateMany({ where: { id: d.id, decision: null }, data: { decision: d.decision, decidedAt: now, decidedBy: 'auto' } });
    if (r.count) d.decision === 'dismissed' ? dismissed++ : queued++;
  }
  for (const rule of plan.rules) {
    const same = await prisma.inboxIgnoreRule.findFirst({ where: { fromDomain: rule.fromDomain, subjectContains: rule.subjectContains } });
    if (!same) await prisma.inboxIgnoreRule.create({ data: rule });
  }
  if (plan.decisions.length) console.log(`[inbox-triage] auto: ${dismissed} dismissed, ${queued} queued for a parser, ${plan.rules.length} rules`);
  return { dismissed, queued, rules: plan.rules.length };
}

/** The backfill: every answered, undecided row. */
export async function autoBackfill(): Promise<void> {
  const rows = await prisma.inboxTriage.findMany({ where: { status: 'done', decision: null, recommend: { in: ['ignore', 'ingest'] } } });
  if (rows.length) await autoHandle(rows);
}
