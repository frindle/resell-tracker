import { parseCcEmail, type CcCommentEvent, type CcReservationEvent } from './ccReservationEmail.ts';

// Mail the inbox triage can settle without the model: BuyingGroup tracking-deadline notices (informational), CardCenter reservation
// mail, and two kinds of notice that carry nothing to record (Amazon Subscribe & Save cancellations, account-change and
// sign-in-code notices with no amounts). Pure, no I/O: lib/inboxKnownMailRun.ts applies the result.

export type KnownMail =
  | { type: 'bg_tracking' }
  | { type: 'group_notice' }
  | { type: 'cc_status'; event: CcReservationEvent }
  | { type: 'cc_comment'; event: CcCommentEvent }
  | { type: 'ignore'; category: 'account' | 'marketing'; reason: string; ruleSubject: string | null };

export type KnownMailInput = { subject: string; body: string; receivedAt: Date | null };

const MONEY = /[$€£]\s?\d|\b\d[\d,]*\.\d{2}\s?(?:usd|dollars)\b/i;
const ORDERISH = /\b(?:order\s*(?:#|number|total|confirmation)|refund|invoice|receipt|payment|charged|tracking\s*(?:#|number))\b/i;

const BG_TRACKING = /tracking upload deadline/i;
const SNS = /subscribe\s*(?:&|&amp;|and)\s*save/i;
const SNS_CANCEL = /subscribe\s*(?:&|&amp;|and)\s*save.{0,60}?cancel\w*/i;
const ACCOUNT_CHANGED = /\b(?:account|profile|password|e-?mail(?: address)?|phone(?: number)?|security (?:info(?:rmation)?|settings?)|sign-?in (?:info(?:rmation)?|settings?))(?: (?:information|details|settings))? (?:was |were |has been |have been |is |are )?(?:changed|updated|modified|reset)\b/i;
const SIGNIN_CODE = /\b(?:sign-?in|log-?in|login|verification|security|one-time|2-step|two-step)\s+(?:code|passcode|pin)\b/i;
const MIN_RULE_SUBJECT = 8;
// Buying-group mail that reaches triage as "other" (a forward) and asks the owner to look: a payment to verify, a payment sent, a receipt, an approved
// reservation, a comment asking for tracking or a cancel, a tracking-update request, a deal update. No consumer reads these yet.
const GROUP_NOTICE_BODY = [
  /\bpayment you need to verify\b/i,
  // A payment-sent notice that points to the account's payment details page; it names no amount.
  /\blogin\W+to\W+your\W+account\W+and\W+\w+\W+to\W+payment\W+details\b/i,
  /\bhas approved the following\b[\s\S]*\bquantity\b/i,
  /\bhave not been submitted\b/i,
  /\bon this deal\b[\s\S]*\bverify\s+your address\b/i,
];
const GROUP_RECEIPT = (b: string) => /^\s*receipt from\b/im.test(b) && /\bpayment sent on\b/i.test(b);
const GROUP_COMMENT = (s: string, b: string) => /^new \w+ on\b/i.test(s) && /\bplease cancel your\b/i.test(b);
const SIGNIN_LINK = /\bclick the link below to sign in\b/i;

/** A static phrase from the subject that is safe to build a rule on: no digits (so no code or id), long enough. */
const rulePhrase = (m: RegExpMatchArray | null): string | null => {
  const p = m?.[0]?.replace(/\s+/g, ' ').trim() ?? '';
  return p.length >= MIN_RULE_SUBJECT && !/\d/.test(p) ? p : null;
};

/**
 * Which known kind this mail is, or null. A notice is only ignored when it names no amount and no order, payment,
 * refund or tracking number, so nothing the importer or a person would want is dropped.
 */
export function classifyKnownMail(m: KnownMailInput): KnownMail | null {
  const subject = m.subject ?? '';
  const body = m.body ?? '';
  // CardCenter's own wording, for status mail whose text never names CardCenter ("X has declined your reservation ... Quantity").
  const ccWording = /\bhas (?:approved|declined|cancell?ed) your reservation\b/i.test(body) && /\bquantity\b/i.test(body);
  const cc = /cardcenter/i.test(body) || /to cardcenter\s*$/i.test(subject) || ccWording;

  // The BuyingGroup API is the source of truth for the deadline; the mail only repeats it.
  if (BG_TRACKING.test(subject)) return { type: 'bg_tracking' };

  if (cc) {
    const e = parseCcEmail(subject, body);
    if (e?.kind === 'status') return { type: 'cc_status', event: e };
    if (e?.kind === 'comment') return { type: 'cc_comment', event: e };
  }

  // Money may move in these (a payment, a receipt), so they are never noise: held for the owner, nothing is written.
  if (GROUP_NOTICE_BODY.some(r => r.test(body)) || GROUP_RECEIPT(body) || GROUP_COMMENT(subject, body)) return { type: 'group_notice' };

  const clean = !MONEY.test(subject) && !MONEY.test(body);
  if (SNS.test(subject) && /cancel/i.test(subject) && /amazon/i.test(`${subject} ${body.slice(0, 2000)}`) && clean)
    return { type: 'ignore', category: 'marketing', reason: 'Amazon Subscribe & Save cancellation notice', ruleSubject: rulePhrase(subject.match(SNS_CANCEL)) };
  if (clean && !ORDERISH.test(subject) && !ORDERISH.test(body)) {
    const a = subject.match(ACCOUNT_CHANGED);
    if (a) return { type: 'ignore', category: 'account', reason: 'Account change notice with no amounts', ruleSubject: rulePhrase(a) };
    const s = subject.match(SIGNIN_CODE);
    if (s) return { type: 'ignore', category: 'account', reason: 'Sign-in code notice', ruleSubject: rulePhrase(s) };
    if (/^sign in to\b/i.test(subject) && SIGNIN_LINK.test(body)) return { type: 'ignore', category: 'account', reason: 'Sign-in link notice', ruleSubject: null };
  }
  return null;
}

/** Short row text for a handled mail: no names, only ids and amounts the mail states. */
export function knownMailReason(k: KnownMail): string {
  switch (k.type) {
    case 'bg_tracking': return 'BuyingGroup tracking deadline notice, informational (the API holds the deadline)';
    case 'cc_status': return `CardCenter reservation ${k.event.status}; the tracker keeps no local reservation record`;
    case 'cc_comment': return 'CardCenter staff comment on a reservation, informational';
    case 'group_notice': return 'Buying-group notice kept for the owner to read (nothing is written)';
    case 'ignore': return k.reason;
  }
}
