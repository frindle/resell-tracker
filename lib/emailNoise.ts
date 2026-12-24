// Mail in the order inbox that is positively known not to be an order, and
// the BuyingGroup deal-expired notice. Pure, no I/O.
//
// Only a known sender (matched on the retailer's own address, after the
// forwarding alias is unwrapped) together with a known subject shape counts.
// Anything else stays in the inbox for a person.

export type NoiseReason = 'promo' | 'sign-in' | 'survey' | 'policy' | 'welcome' | 'group-status' | 'apple-trial';
export type NoiseClass = {
  reason: NoiseReason;
  /** Skip the 7-day archive: the message holds a redemption code Penn does not want stored. */
  purge: boolean;
};

const domains = (senders: readonly string[]) => senders.map(a => a.slice(a.lastIndexOf('@') + 1).toLowerCase());
const onDomain = (senders: readonly string[], d: string) => domains(senders).some(x => x === d || x.endsWith(`.${d}`));

const PAYMENT_WORDS = /\b(?:payouts?|payments?|paid|refund(?:ed)?|received)\b/;

// "the following deal", "the following two deals".
const BFMR_DEAL_BLAST = /\bour payout (?:for|on) the following (?:\S+\s+)?deals?\b|\badded a new deal\b/i;
// The payment table's "Total 3 $1,234.50" row counts too: a real payment can carry a new-deal footer.
const BFMR_PAID_BODY = /\bpayment sent\b|\btotal paid\b|\byou(?:'ve| have) been paid\b|^\s*total\s+(?:\d+\s*)?\$\s*[\d,]/im;

const BG_NEWSLETTER_BODY = /\bhere are our [^\n]{1,30}deals for today\b|\bthank you\b[\s\S]*\bfrom all of us at\b|\bon deals\b[\s\S]*\brequest a payout\b/i;
// BFMR's policy / community letters ("thank you to our ..." more than once, no money anywhere).
const BFMR_LETTER_BODY = /\bthank you to this\b[\s\S]*\bthank you to our\b/i;

/** Why a message is not an order, or null when it is not positively known. */
export function classifyNonOrder(senders: readonly string[], rawSubject: string, body = ''): NoiseClass | null {
  const subject = String(rawSubject ?? '').replace(/^\s*(?:(?:fwd?|fw)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!subject) return null;
  const note = (reason: NoiseReason, purge = false): NoiseClass => ({ reason, purge });

  if (onDomain(senders, 'cardcenter.cc')) {
    if (/^new sign-in\b/.test(subject)) return note('sign-in');
    // Duplicates the API state the tracker already syncs.
    if (/^(?:cards|reservations|tracking) submitted$/.test(subject)) return note('group-status');
    // "Payment <id> for $<amount> USD": the CardCenter payment sync (app/api/cardcenter/sync-payments) records that payment.
    if (/^payment \S*\d\S* for \$? ?[\d,]+(?:\.\d\d)? [a-z]+$/.test(subject)) return note('group-status');
    // "Store: 15% off ..." gift-card promos.
    // A payment / payout / refund notice is never a promo, whatever figures it carries.
    if (/^[^:]{2,50}:\s.*(?:\d\s*%|\$\s*\d[\d,.]*\s*off\b|gift\s*card|\bfree\b|bonus|\boff\b|daily drop)/.test(subject) && !PAYMENT_WORDS.test(subject)) return note('promo');
    return null;
  }
  if (onDomain(senders, 'buyformeretail.com') || onDomain(senders, 'bfmr.com')) {
    if (/^(?:cards|reservations|tracking) submitted$/.test(subject)) return note('group-status');
    // Deal blasts start with "deal(s)" or announce a new deal; a payout or payment notice must stay a real email.
    if (/^(?:\w+\s+)?deals?\b|\bnew deals?\b|^deal update\b|^available now\b|\bin stock\b|reservations added|black friday|same-day pay\b/.test(subject) && !PAYMENT_WORDS.test(subject)) return note('promo');
    // A deal's payout going up or down is an ad ("our payout for the following deal ... that is $X above retail"), not money moving.
    // Only that wording in the body exempts a payout subject, and never next to a sent-payment table.
    if (BFMR_DEAL_BLAST.test(body) && !BFMR_PAID_BODY.test(body)) return note('promo');
    // Holiday and closure notices.
    if (/\bnotice for this\b/.test(subject) && !PAYMENT_WORDS.test(subject)) return note('policy');
    // A community letter from the team: thanks and a statement, nothing to import.
    if (BFMR_LETTER_BODY.test(body) && !BFMR_PAID_BODY.test(body) && !PAYMENT_WORDS.test(subject)) return note('policy');
    // A thank-you letter from the team (its subject may open with emoji).
    // A thank-you for tracking, cards, an order or a payment stays a real email.
    if (/^\W*thank you for\b/.test(subject) && !/\b(?:tracking|cards?|reservations?|submit\w*|orders?|items?)\b/.test(subject)
      && !PAYMENT_WORDS.test(subject) && !BFMR_PAID_BODY.test(body)) return note('policy');
    return null;
  }
  if (onDomain(senders, 'buyinggroup.com')) {
    // Newsletter / deal-digest subjects ("... thank you ...", "... return per ...", "... update is live", "<word> update", "new ... deal ...");
    // a payout, payment, receipt, commitment or claim notice never is, and a warehouse, address, shipping or tracking update stays visible.
    if (/^\S*\d\S*\s+\w+\s+thank you\b|\breturn per\b|\bupdate is \w+$|^(?!.*\b(?:warehouse|address|shipping|tracking)\b)(?:\w+\s+)+update$|^new\b.*\bdeals?\b/.test(subject) && !PAYMENT_WORDS.test(subject) && !/receipt|commitment|claim/.test(subject)) return note('promo');
    // Newsletters the subject does not give away, known by their body: the daily "here are our ... deals for today" digest
    // (it only advertises payouts), a "thank you ... from all of us at" note, the how-it-works guide ("... on deals ... request a payout").
    // Never next to a sent-payment table.
    if (BG_NEWSLETTER_BODY.test(body) && !BFMR_PAID_BODY.test(body) && !PAYMENT_WORDS.test(subject) && !/receipt|commitment|claim/.test(subject)) return note('promo');
    // Holiday and closure notices ("... holiday warehouse hours ...").
    if (/\bholiday\b.*\bhours\b/.test(subject) && !PAYMENT_WORDS.test(subject) && !/receipt|commitment|claim/.test(subject)) return note('policy');
    return null;
  }
  if (onDomain(senders, 'walmart.com') || onDomain(senders, 'medallia.com')) {
    if (/\bsurvey\b|your recent feedback/.test(subject) && !/\border\b/.test(subject)) return note('survey');
    return null;
  }
  if (onDomain(senders, 'amazon.com') || onDomain(senders, 'wholefoodsmarket.com')) {
    if (/^your recent amazon purchase includes an? apple [a-z+ ]+ trial$/.test(subject)) return note('apple-trial', true);
    if (/^updates to our conditions of use/.test(subject) || /^your new subscription$/.test(subject)) return note('policy');
    // "Review your <item> delivery": a post-delivery feedback request, never an order.
    if (/^review your\b.*\bdelivery$/.test(subject)) return note('survey');
    return null;
  }
  if (onDomain(senders, 'lenovo.com')) {
    if (/^welcome to lenovo\b/.test(subject)) return note('welcome');
    return null;
  }
  return null;
}

/** What BuyingGroup's "Your Commitment Has Been Affected - Deal Expired" notice says. */
export type BgExpiry = {
  /** The commitment that was split and keeps the items already received; null when the notice names no split. */
  originalId: string | null;
  originalQuantity: number | null;
  /** The commitment that expired. */
  expiredId: string;
  expiredQuantity: number | null;
};

const CM_ID = /(CM-[A-Za-z0-9-]+)/;

function section(body: string, heading: RegExp): { id: string; qty: number | null } | null {
  const m = heading.exec(body);
  if (!m) return null;
  const rest = body.slice(m.index + m[0].length, m.index + m[0].length + 400);
  const id = rest.match(new RegExp(`commitment:\\s*${CM_ID.source}`, 'i'));
  if (!id) return null;
  const q = rest.match(/quantity:\s*(\d{1,6})/i);
  return { id: id[1], qty: q ? parseInt(q[1], 10) : null };
}

export type BgUploadDeadline = { commitmentId: string | null };

/** A "Tracking Upload Deadline" reminder: the id is the first CM id in the body, null when it has none. */
export function parseBgUploadDeadline(subject: string, body: string): BgUploadDeadline | null {
  // Also the other BuyingGroup notices that only need a person (claim needs more info, claim notification, change request approved/rejected,
  // a request from the support team): same held alert, nothing written.
  // A payment or payout subject is left to the remittance parser, which runs after this one.
  const lower = String(subject ?? '').toLowerCase();
  if (!/tracking\s+upload\s+deadline/.test(lower)
    && (PAYMENT_WORDS.test(lower) || !/\bclaim\s+\S+\s+needs\s+more\b|^\s*notification of claim\b|\brequest\s+(?:approved|rejected)\s*$|\brequest from our \w+ team\b/.test(lower))) return null;
  return { commitmentId: String(body ?? '').match(CM_ID)?.[1] ?? null };
}

export function parseBgExpiry(subject: string, body: string): BgExpiry | null {
  if (!/commitment has been affected/i.test(subject) || !/deal expired/i.test(subject)) return null;
  const text = String(body ?? '');
  const original = section(text, /original commitment[^\n]*/i);
  const remainder = section(text, /remainder commitment[^\n]*/i);
  if (remainder) return { originalId: original?.id ?? null, originalQuantity: original?.qty ?? null, expiredId: remainder.id, expiredQuantity: remainder.qty };
  // Nothing was received, so the commitment itself expired.
  const whole = text.match(new RegExp(`commitment:\\s*${CM_ID.source}`, 'i'));
  if (!whole) return null;
  return { originalId: null, originalQuantity: null, expiredId: whole[1], expiredQuantity: null };
}

/** CardCenter's "Card issue ..." and "New comment on ... gift card (#id)" mails: a card has a problem and the payment can be on hold until the seller answers. */
export function parseCardIssue(senders: readonly string[], rawSubject: string, html = ''): { ccCardId?: string } | null {
  const subject = String(rawSubject ?? '').replace(/^\s*(?:(?:fwd?|fw)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!onDomain(senders, 'cardcenter.cc') || !/^(card issue\b|new comment on .*\bgift card \(#\d+\))/.test(subject)) return null;
  const ccCardId = (/\bgift card \(#(\d+)\)/.exec(subject) ?? /cardcenter\.cc\/GiftCards\/(\d+)/i.exec(html))?.[1];
  return ccCardId ? { ccCardId } : {};
}

/**
 * A BFMR notice that asks the owner to look (deadline digests, payment details changed, support replies) but that no
 * consumer reads: held once as an alert, nothing is written. A real payment is parsed before this is asked.
 */
export function parseBfmrNotice(senders: readonly string[], rawSubject: string, body: string): boolean {
  // BigSky's receipt that says a payment was sent: money moved, so never noise; held once, nothing written (no BigSky payment parser).
  if (onDomain(senders, 'bigskybuyers.com') && /\breceipt\b/i.test(rawSubject) && /\bpayment sent\b/i.test(body)) return true;
  if (!onDomain(senders, 'buyformeretail.com') && !onDomain(senders, 'bfmr.com')) return false;
  const subject = String(rawSubject ?? '').replace(/^\s*(?:(?:fwd?|fw)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  return /^payment \w+ changed$|^payout account updated$|\bfollowing \w+ on \w+/.test(subject) || /\brejected items\b/i.test(body);
}

/**
 * A retailer notice that asks the owner to look (an Amazon delivery notice, a Walmart return-pickup reminder, Walmart items
 * that can be delivered) but that no consumer reads: held once as an alert, nothing is written. Only a mail the order
 * parser read as kind 'other' (or the return reminder as a refund), so a receipt, refund, cancel or payment is never taken here.
 */
export function parseRetailNotice(platform: string, kind: string, rawSubject: string): boolean {
  const subject = String(rawSubject ?? '').replace(/^\s*(?:(?:fwd?|fw)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
  // A return reminder mentions the refund to come, so the order parser may read it as a refund with no amount: still no money moved.
  if (platform === 'Walmart' && /^reminder:? your return will be\b/.test(subject)) return kind === 'other' || kind === 'refund';
  if (kind !== 'other') return false;
  // "Your payment to <merchant> is complete" is an Amazon Pay receipt: money moved and nothing here reads it, so a person sees it once.
  return (platform === 'Amazon' && /^(?:delivery\b|your payment to .+ is complete$)/.test(subject)) || (platform === 'Walmart' && /^delivery items\b/.test(subject));
}
