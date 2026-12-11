import { prisma } from '@/lib/db';
import { classifyKnownMail, knownMailReason, type KnownMail } from '@/lib/inboxKnownMail';
import { shouldRecordEmailDue } from '@/lib/bgTrackingDue';
import { loadSharedDomains } from '@/lib/inboxTriageAuto';
import { safeIgnoreRule } from '@/lib/inboxTriage';

// Settles mail the triage model does not need to see (lib/inboxKnownMail.ts): the row is stored as handled with an
// auto decision, like the rows lib/inboxTriageAuto.ts decides. Never deletes, moves or imports mail. Logs ids and
// counts only, never a subject or text.

type Base = { fromDomain: string; subject: string; receivedAt: Date | null };
const OPEN = ['ACTIVE', 'PARTIALLY FULFILLED'];

function fieldsOf(k: KnownMail): Record<string, string> {
  switch (k.type) {
    case 'bg_tracking': return { deal: k.parsed.dealId, deadline: k.parsed.dueAt?.toISOString() ?? '', basis: k.parsed.basis };
    case 'cc_status': return { status: k.event.status, reservation_id: k.event.reservationId ?? '', brand: k.event.brand ?? '', value: String(k.event.value ?? ''), quantity: String(k.event.quantity ?? ''), rate: String(k.event.rate ?? '') };
    case 'cc_comment': return { brand: k.event.brand, quantity: String(k.event.quantity), value: String(k.event.value), comment: k.event.comment };
    case 'ignore': return {};
  }
}

/** Record the deadline on the open commitments of the deal that have no API deadline. Returns the commitments the deal has. */
async function recordTrackingDeadline(dealId: string, dueAt: Date | null): Promise<number> {
  const rows = await prisma.buyingGroupCommitment.findMany({
    where: { dealId, status: { in: OPEN } },
    select: { id: true, trackingDueSource: true },
  });
  if (dueAt) {
    const ids = rows.filter(shouldRecordEmailDue).map(r => r.id);
    if (ids.length) await prisma.buyingGroupCommitment.updateMany({ where: { id: { in: ids } }, data: { trackingDueAt: dueAt, trackingDueSource: 'email' } });
  }
  return rows.length;
}

async function ensureIgnoreRule(base: Base, subject: string | null): Promise<void> {
  if (!subject) return;
  const rule = safeIgnoreRule({ fromDomain: base.fromDomain, ruleFromDomain: base.fromDomain, ruleSubject: subject }, await loadSharedDomains());
  if (!rule || !rule.subjectContains) return;
  const same = await prisma.inboxIgnoreRule.findFirst({ where: { fromDomain: rule.fromDomain, subjectContains: rule.subjectContains } });
  if (!same) await prisma.inboxIgnoreRule.create({ data: rule });
}

/**
 * Handle one message if it is a known kind. True when the row was stored as handled; false when the mail goes on to
 * the model (not a known kind, or a tracking deadline for a deal the tracker does not know).
 */
export async function handleKnownMail(messageId: string, base: Base, body: string): Promise<boolean> {
  const k = classifyKnownMail({ subject: base.subject, body, receivedAt: base.receivedAt });
  if (!k) return false;
  const reason = knownMailReason(k);
  if (k.type === 'bg_tracking') {
    const known = await recordTrackingDeadline(k.parsed.dealId, k.parsed.dueAt);
    // An unknown deal (the commitment sync has not seen it yet) stays for review, so the deadline is not lost.
    if (!known || !k.parsed.dueAt) return false;
  } else if (k.type === 'ignore') {
    await ensureIgnoreRule(base, k.ruleSubject);
  }
  const category = k.type === 'bg_tracking' ? 'order' : k.type === 'ignore' ? k.category : 'other';
  const data = {
    ...base, status: 'done', error: null, category, recommend: 'ignore', reason: reason.slice(0, 200),
    fields: JSON.stringify(fieldsOf(k)), decision: 'dismissed', decidedAt: new Date(), decidedBy: 'auto', answeredBy: 'local',
  };
  await prisma.inboxTriage.upsert({ where: { messageId }, create: { messageId, ...data }, update: data });
  console.log(`[inbox-triage] known mail handled: ${k.type}`);
  return true;
}
