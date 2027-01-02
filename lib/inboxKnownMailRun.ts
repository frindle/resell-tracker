import { prisma } from '@/lib/db';
import { classifyKnownMail, knownMailReason, type KnownMail } from '@/lib/inboxKnownMail';
import { loadSharedDomains } from '@/lib/inboxTriageAuto';
import { safeIgnoreRule } from '@/lib/inboxTriage';
import { runAutoSubmitForReservation } from '@/lib/ccAutoSubmitRun';

// Settles mail the triage model does not need to see (lib/inboxKnownMail.ts): the row is stored as handled with an
// auto decision, like the rows lib/inboxTriageAuto.ts decides. Never deletes, moves or imports mail. Logs ids and
// counts only, never a subject or text.

type Base = { fromDomain: string; subject: string; receivedAt: Date | null };

function fieldsOf(k: KnownMail): Record<string, string> {
  switch (k.type) {
    case 'bg_tracking': return {};
    case 'cc_status': return { status: k.event.status, reservation_id: k.event.reservationId ?? '', brand: k.event.brand ?? '', value: String(k.event.value ?? ''), quantity: String(k.event.quantity ?? ''), rate: String(k.event.rate ?? '') };
    case 'cc_comment': return { brand: k.event.brand, quantity: String(k.event.quantity), value: String(k.event.value), comment: k.event.comment };
    case 'group_notice': case 'ignore': return {};
  }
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
 * the model (not a known kind).
 */
export async function handleKnownMail(messageId: string, base: Base, body: string): Promise<boolean> {
  const k = classifyKnownMail({ subject: base.subject, body, receivedAt: base.receivedAt });
  if (!k) return false;
  const reason = knownMailReason(k);
  if (k.type === 'ignore') {
    await ensureIgnoreRule(base, k.ruleSubject);
  }
  // A group notice stays undecided in the owner's review list; escalatedAt keeps it out of the parser-report queue.
  if (k.type === 'group_notice') {
    const held = { ...base, status: 'done', error: null, category: 'order', recommend: 'review', reason: reason.slice(0, 200), fields: '{}', decision: null, decidedAt: null, decidedBy: null, escalatedAt: new Date(), answeredBy: 'local' };
    await prisma.inboxTriage.upsert({ where: { messageId }, create: { messageId, ...held }, update: held });
    console.log(`[inbox-triage] known mail held: ${k.type}`);
    return true;
  }
  const category = k.type === 'bg_tracking' ? 'order' : k.type === 'ignore' ? k.category : 'other';
  const data = {
    ...base, status: 'done', error: null, category, recommend: 'ignore', reason: reason.slice(0, 200),
    fields: JSON.stringify(fieldsOf(k)), decision: 'dismissed', decidedAt: new Date(), decidedBy: 'auto', answeredBy: 'local',
  };
  await prisma.inboxTriage.upsert({ where: { messageId }, create: { messageId, ...data }, update: data });
  console.log(`[inbox-triage] known mail handled: ${k.type}`);
  // The mail is only a trigger: the job re-reads the reservation from CardCenter and decides from that.
  if (k.type === 'cc_status' && k.event.reservationId) {
    const id = Number(k.event.reservationId);
    if (Number.isSafeInteger(id)) void runAutoSubmitForReservation(id).catch(() => console.error('[cc-auto-submit] mail trigger failed'));
  }
  return true;
}
