import { simpleParser } from 'mailparser';
import { parseBgReceipt, type BgReceipt } from './bgReceiptEmail.ts';
import { parseRemittanceEmail, type RemittanceParse } from './remittanceParse.ts';
import { REMITTANCE_PARSERS } from './remittanceParsers.ts';
import type { PayPalReceipt } from './paypalReceipt.ts';
import { classifyNonOrder, parseBgExpiry, parseBgUploadDeadline, parseBfmrNotice, parseCardIssue, parseRetailNotice, type NoiseClass, type BgExpiry, type BgUploadDeadline } from './emailNoise.ts';
import { parseBgPriceChange, type BgPriceChange } from './bgPriceChange.ts';
import { parseWalmartReturnLabel, type WalmartReturnLabel } from './walmartReturnLabel.ts';
import { trustedForwardFromParsed, directDmarcPassFromParsed } from './forwardedSender.ts';
import { parseAmazonReturnEmail, type AmazonReturn } from './amazonReturnEmail.ts';
import { parseAmazonReturnEvent, type AmazonReturnEvent } from './amazonReturnEvent.ts';
import { pickLabelPdfs, labelPdfMeta, type LabelPdfMeta } from './walmartLabelPdf.ts';
import { parseExpectedDelivery } from './expectedDelivery.ts';
import { chooseEmailDate, emailDeliveredAt, type DateSource } from './orderedAt.ts';
import { extractUberRedeemLink, UBER_URL_RE } from './uberGiftIngest.ts';
import type { AmazonReward } from './amazonReward.ts';
import { parseAmazonGiftMail, AMAZON_GC_URL_RE, type AmazonGiftMail } from './amazonGiftIngest.ts';
import { parseCashstarGiftMail, isCashstarSender, CASHSTAR_URL_RE, type CashstarGiftMail } from './cashstarGift.ts';
import { deliveryRecipient, extractEgiftDelivery, type EgiftDelivery } from './egiftDelivery.ts';
import { parseOrderEmail, unwrapReverseAlias, isOrderEmail, isGroupSender, GROUP_SENDER, type ActionInfo, htmlToText, plainTextWithMarkup, emailAddresses, parseHeaderDate, orderNumberFromLinks, amazonLinkedOrder, trackingFromLinks, carriesOrderTracking, itemFromImageAlts, type ExtraOrder, type CancelInfo, type RefundInfo, type DelayInfo, type EmailKind, type EmailPlatform, type ParsedOrderFields } from './emailParse.ts';

// Gmail messages are identified by numeric IMAP UID, Cloudflare ones by the
// worker's string key.
export type MessageId = number | string;

// The sender test lives in emailParse (it decides which mail can be 'action-needed'); re-exported for the callers here.
export { isGroupSender };

/** Which buying group an address list belongs to ("bfmr", "bigskybuyers", ...), or null when none. */
export function groupOf(addresses: readonly string[]): string | null {
  for (const a of addresses) {
    const m = GROUP_SENDER.exec(a.trim());
    if (m) return /([a-z0-9-]+)\.com$/i.exec(m[0])![1].toLowerCase();
  }
  return null;
}

// Sign-in codes and other account mail: read elsewhere (lib/bigskyAutoLogin.ts) or meant for a person, never reported.
const ACCOUNT_MAIL = /\b(?:sign[- ]?in|log[- ]?in|one[- ]time|otp|passcode|password|verification code|verify your (?:email|account))\b/i;

/** Buying-group mail that no parser recognized: handed to `onUnparsed`, which counts it (lib/escalation.ts). */
export type UnparsedGroupMail = { group: string; subject: string; body: string; date: Date | null };

export type ParsedEmailOrder = {
  uid: MessageId;
  messageId: string;
  subject: string; // the retailer's subject, unwrapped from a forward
  from: string; // the retailer's From, unwrapped from a forward
  date: string;
  /** The message carried no Date: `date` is the time it was read, which changes on every re-read. */
  undated?: boolean;
  /** Where `date` came from; only 'direct' and 'forwarded-original' are the retailer's own time (lib/orderedAt.ts). */
  dateSource?: DateSource;
  platform: EmailPlatform;
  kind: EmailKind;
  forwarded: boolean;
  orderNumber: string;
  itemDescription: string;
  cost: number;
  shippingAddress: string;
  trackingNumbers: string[];
  recipients: string[]; // addresses it was sent to or forwarded from (routing)
  senders: string[]; // the retailer's address (routing fallback)
  rawSnippet: string; // first ~300 chars of plain text for display
  cancel?: CancelInfo; // cancellation emails: amount and whether the whole order went
  refund?: RefundInfo; // Walmart refund emails: why, how much, whole order or not (lib/emailAutoImportPlan.ts acts on it)
  /** The merchant's expected delivery days (YYYY-MM-DD) from an Amazon / Walmart order or shipping email, or any delay notice. Read relative to `date`. */
  expected?: { start: string; end: string };
  delay?: DelayInfo; // delay notices: the new estimate when the email gives one
  action?: ActionInfo; // action-needed emails: the store's deadline for the answer, '' when none
  extraOrders?: ExtraOrder[]; // a shipping/delivery email covering more than one order: the others
  boxUnits?: number; // the item count that email gives for all its orders together
  noise?: NoiseClass; // positively not an order (only when the caller asks): safe to delete
  bgExpiry?: BgExpiry; // a BuyingGroup deal-expired notice (only when the caller asks for them)
  bgUploadDeadline?: BgUploadDeadline; // a BuyingGroup "Tracking Upload Deadline" reminder: held once as an alert, nothing written
  cardIssue?: true; // a CardCenter "Card issue" mail: one priority push to the owner, and lib/cardcenterIssue.ts attaches the card's photo and receipt
  ccCardId?: string; // CardCenter's id of that card, when the mail gives it
  bfmrNotice?: true; // a BFMR notice no consumer reads (deadline digest, payment details changed, support reply): held once as an alert, nothing written
  retailNotice?: true; // an Amazon / Walmart notice no consumer reads (delivery notice, return-pickup reminder, Amazon Pay receipt): held once as an alert, nothing written
  bgPriceChange?: BgPriceChange; // a BuyingGroup "Commitment Price Change Scheduled" notice (same)
  bgReceipt?: BgReceipt; // a BuyingGroup.com receipt email (only when the caller asks for them)
  remittance?: RemittanceParse; // a buying group's payment email: amount, payment id, tracking numbers with values (same flag)
  payment?: PayPalReceipt; // PayPal payment receipts (kind 'payment'): merchant, amount, card, transaction id
  orderLink?: string; // Amazon order/shipping emails: a safe link to the order's detail page (lib/amazonOrderLink.ts)
  merchandiseSubtotal?: number; // Costco order emails: merchandise after discounts, before tax and shipping
  paymentLast4?: string; // the paying card's last 4 (Uber gift-card receipts)
  returnLabel?: WalmartReturnLabel & { labelPdfs?: LabelPdfMeta[] }; // a Walmart return-label email: the return's FedEx tracking (lib/walmartReturnLabelDb.ts)
  amazonReward?: AmazonReward; // an Amazon "Gift Card Reward" email: the credit its order gets (lib/amazonRewardDb.ts); never an order
  amazonReturn?: AmazonReturn; // an Amazon "Return request confirmed" email: the ids the extension needs to fetch the label (lib/amazonReturnLabelDb.ts)
  amazonReturnEvent?: AmazonReturnEvent; // an Amazon return started / drop-off / refund email: becomes an OrderReturn row (lib/amazonReturnEventDb.ts)
  // Costco eGift delivery emails: the secret delivery link. NON-ENUMERABLE on purpose, so it never
  // reaches JSON.stringify (the /api/email/sync response) or a spread copy. Read only by lib/egiftIngest.
  readonly egiftDelivery?: EgiftDelivery;
  // Uber gift-card receipts: the secret redeem link. NON-ENUMERABLE for the same reason; read by lib/uberGiftIngestDb.
  readonly uberRedeemLink?: string;
  // Amazon-bought eGift mail (the gift email with its gc/n link, or the buyer's confirmation): NON-ENUMERABLE too; read by lib/amazonGiftIngestDb.
  readonly amazonGift?: AmazonGiftMail;
  // CashStar Best Buy eGift mail (receipt, delivery with its view link, or other): NON-ENUMERABLE too; read by lib/cashstarGiftIngestDb.
  readonly cashstarGift?: CashstarGiftMail;
};

/** The Los Angeles calendar day of a time, YYYY-MM-DD. */
const laDay = (d: Date): string => d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });

const EGIFT_URL_RE = /https?:\/\/[^\s)>"'\]]*memberedelivery\.com[^\s)>"'\]]*/gi;

function withEgiftDelivery<T extends object>(row: T, d: EgiftDelivery | null): T {
  if (d) Object.defineProperty(row, 'egiftDelivery', { value: d, enumerable: false });
  return row;
}

function withUberLink<T extends object>(row: T, link: string | null, gift: AmazonGiftMail | null = null, cashstar: CashstarGiftMail | null = null): T {
  if (link) Object.defineProperty(row, 'uberRedeemLink', { value: link, enumerable: false });
  if (gift) Object.defineProperty(row, 'amazonGift', { value: gift, enumerable: false });
  if (cashstar) Object.defineProperty(row, 'cashstarGift', { value: cashstar, enumerable: false });
  return row;
}

// How much of an order a parse found; picks between the text and HTML parts.
function found(p: ParsedOrderFields): number {
  return (p.orderNumber ? 4 : 0) + (p.cost > 0 ? 2 : 0) + (p.trackingNumbers.length ? 2 : 0)
    + (p.itemDescription ? 1 : 0) + (p.shippingAddress ? 1 : 0) + (p.platform !== 'Unknown' ? 1 : 0);
}

/**
 * The chosen part's parse, made no less careful than the other part's about a cancel: a cancel that one part holds (a
 * condition, a date, an ask) is never applied because the other part left it out. When the chosen part reads as a cancel
 * and the other as the store asking, it is the store asking; when both read as a cancel, it applies only if both apply,
 * covers the whole order only if both say so, and is partial or in doubt if either is.
 */
export function strictCancel(chosen: ParsedOrderFields, other: ParsedOrderFields): ParsedOrderFields {
  if (chosen.kind !== 'cancelled' || !chosen.cancel) return chosen;
  if (other.kind === 'action-needed') return { ...chosen, kind: 'action-needed', action: other.action, cancel: other.cancel };
  if (other.kind !== 'cancelled' || !other.cancel) return chosen;
  const a = chosen.cancel, b = other.cancel;
  const confirmed = a.confirmed === false || b.confirmed === false ? false : a.confirmed;
  const partial = a.partial || b.partial, doubt = a.doubt || b.doubt;
  const merged: CancelInfo = {
    ...a, whole: a.whole && b.whole,
    ...(partial ? { partial: true as const } : {}), ...(doubt ? { doubt: true as const } : {}),
    ...(confirmed === false && !a.undeliverable ? { confirmed: false } : {}),
  };
  return { ...chosen, cancel: merged };
}

/**
 * Parse one raw MIME message into an order row. `envelopeTo` (the SMTP
 * recipient, when the source knows it) is added to `recipients` ahead of the
 * header-derived ones. Returns null when `shared` and it is not order mail.
 */
export async function parseRawOrderEmail(
  raw: Buffer | Uint8Array | string,
  id: MessageId,
  opts: { shared?: boolean; envelopeTo?: string; bgReceipts?: boolean; noise?: boolean; onUnparsed?: (m: UnparsedGroupMail) => void } = {},
): Promise<ParsedEmailOrder | null> {
  const parsed = await simpleParser(typeof raw === 'string' || Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
  const originalFrom = trustedForwardFromParsed(parsed)?.originalSender;
  const parse = (text: string) => parseOrderEmail({
    subject: parsed.subject ?? '',
    from: parsed.from?.text ?? '',
    ...(originalFrom ? { trustedFrom: originalFrom } : {}),
    text,
    headerLines: (parsed.headerLines ?? []).map(h => ({ key: h.key, line: h.line })),
  });
  const plain = plainTextWithMarkup(parsed.text ?? '');
  const htmlText = typeof parsed.html === 'string' ? htmlToText(parsed.html) : '';
  const html = typeof parsed.html === 'string' ? parsed.html : '';
  let p = parse(plain || htmlText);
  // Some clients (Tuta) forward with the HTML flattened into a few lines of
  // text/plain; read the HTML too and keep whichever finds more of the order.
  if (plain && htmlText) {
    const fromHtml = parse(htmlText);
    // A split parse carries no tracking, so it scores lower; it still wins, or
    // the other part's tracking would all land on the first order.
    const splitHtml = !!fromHtml.extraOrders?.length;
    const splitPlain = !!p.extraOrders?.length;
    const htmlWins = splitHtml || splitPlain ? splitHtml && (!splitPlain || found(fromHtml) > found(p)) : found(fromHtml) > found(p);
    p = htmlWins ? strictCancel(fromHtml, p) : strictCancel(p, fromHtml);
  }
  // Walmart's product titles are only in the images' alt text. A cancellation
  // subject cuts the title short, so the full one wins there.
  if (html && p.platform === 'Walmart' && (!p.itemDescription || p.kind === 'cancelled' || /(?:\.{3}|…)/.test(p.subject))) {
    const fromAlts = itemFromImageAlts(html);
    if (fromAlts) p = { ...p, itemDescription: fromAlts };
  }
  // One box, two orders: the total, items and tracking are both orders' together, so neither order gets them.
  if (p.platform === 'Amazon' && (p.kind === 'shipped' || p.kind === 'delivered') && p.orderNumber && !p.extraOrders?.length) {
    const other = amazonLinkedOrder(`${parsed.text ?? ''}\n${html}`, p.orderNumber);
    if (other) p = { ...p, itemDescription: '', cost: 0, trackingNumbers: [], extraOrders: [{ orderNumber: other, itemDescription: '', trackingNumbers: [] }] };
  }
  const boxUnits = p.extraOrders?.length ? Number(/\b(\d{1,3}) items?\b/i.exec(p.subject)?.[1] ?? 0) : 0;
  // HTML-to-text drops links, and some fields only live in them.
  if (html) {
    if (!p.orderNumber) p = { ...p, orderNumber: orderNumberFromLinks(html) };
    // Not for a multi-order email: a link may belong to any of its orders.
    if (carriesOrderTracking(p.kind) && !p.extraOrders?.length) {
      const more = trackingFromLinks(html).filter(t => !p.trackingNumbers.includes(t));
      if (more.length) p = { ...p, trackingNumbers: [...p.trackingNumbers, ...more] };
    }
  }
  // Buying groups (BigSky, BuyingGroup.com, BFMR) never send retailer orders,
  // but their mail can name a store, an order number and a cancel, so it is
  // never imported and never alerted on; it stays in the inbox. BigSky's
  // sign-in codes are read there by lib/bigskyAutoLogin.ts.
  const bare = (platform: EmailPlatform): ParsedEmailOrder => ({
    uid: id, messageId: parsed.messageId ?? String(id), subject: p.subject, from: p.from,
    date: (parsed.date ?? new Date()).toISOString(), platform, kind: 'other', forwarded: p.forwarded,
    orderNumber: '', itemDescription: '', cost: 0, shippingAddress: '', trackingNumbers: [],
    recipients: [...p.recipients], senders: p.senders, rawSnippet: '',
  });
  // Uber's redeem link: on the receipt, or on the separate "sent you a gift" email that is not an order itself.
  const uberLink = p.platform === 'Uber' ? extractUberRedeemLink(html, plain, htmlText) : null;
  const amazonGift = p.platform === 'Amazon'
    ? parseAmazonGiftMail({ from: `${p.from} ${p.senders.join(' ')}`, subject: p.subject, html, text: plain || htmlText, at: (parsed.date ?? new Date()).toISOString() }) : null;
  // The address a gift card email was sent to (a forward's original To, else the To header) is the one the card's page asks
  // for; the worker's envelope recipient is the tracker's inbox, used only when nothing else names one.
  const inbox = emailAddresses(opts.envelopeTo);
  const headerTo = (Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [])
    .flatMap(t => t.value.map(v => v.address ?? ''));
  const sentTo = deliveryRecipient([...(p.forwardedTo ?? []), ...headerTo], inbox);
  // CashStar's Best Buy eGift mail never goes through the order importer (it keys orders by digits, CashStar's numbers are mostly letters):
  // the generic parse of its order number, cost and kind is dropped, so it is no order email (isOrderEmail) and lib/cashstarGiftIngest makes the order.
  const cashstarFrom = originalFrom ?? unwrapReverseAlias(parsed.from?.value?.[0]?.address ?? '');
  const cashstarGift = isCashstarSender(cashstarFrom)
    ? parseCashstarGiftMail({ from: cashstarFrom, html, text: plain || htmlText, at: (parsed.date ?? new Date()).toISOString(), to: sentTo }) : null;
  if (cashstarGift) p = { ...p, orderNumber: '', cost: 0, itemDescription: '', kind: 'other' };
  // Mail the parser positively knows is not an order. Nothing of its body is kept.
  if (opts.shared && opts.noise) {
    const noise = classifyNonOrder(p.senders, p.subject, p.body);
    if (noise && !uberLink && !amazonGift && !cashstarGift && !p.amazonReward) return { ...bare(p.platform), noise };
  }
  // CardCenter reports a card problem: pushed once to the owner by the plan (not a group-sender notice, so it sits outside that block).
  const cardIssue = opts.shared ? parseCardIssue(p.senders, p.subject, html) : null;
  if (cardIssue) return { ...bare(p.platform), cardIssue: true, ...cardIssue };
  if (opts.shared && isGroupSender(p.senders)) {
    const date0 = parsed.date ?? null;
    // BuyingGroup receipts are handed to the receipt sync, never imported.
    const bgReceipt = opts.bgReceipts ? parseBgReceipt(p.subject, p.body) : null;
    if (bgReceipt) return { ...bare('BuyingGroup'), bgReceipt };
    const bgExpiry = opts.bgReceipts ? parseBgExpiry(p.subject, p.body) : null;
    if (bgExpiry) return { ...bare('BuyingGroup'), bgExpiry };
    const bgPriceChange = opts.bgReceipts ? parseBgPriceChange(p.subject, p.body) : null;
    if (bgPriceChange) return { ...bare('BuyingGroup'), bgPriceChange };
    const bgUploadDeadline = opts.bgReceipts ? parseBgUploadDeadline(p.subject, p.body) : null;
    if (bgUploadDeadline) return { ...bare('BuyingGroup'), bgUploadDeadline };
    // A payment table is read one table row per line. The text a mail library derives from HTML-only mail runs the rows
    // together and wraps them, and flattening the HTML as written puts each cell on its own line when the source does
    // (BFMR's does), so the source's own line breaks are collapsed first, as a browser does, and only tags break lines.
    const remittanceBody = html ? htmlToText(html.replace(/\s+/g, ' ')) : p.body;
    const remittance = opts.bgReceipts && date0 ? parseRemittanceEmail(REMITTANCE_PARSERS, { senders: p.senders, subject: p.subject, body: remittanceBody, day: laDay(date0) }) : null;
    if (remittance) return { ...bare(p.platform), remittance };
    if (opts.bgReceipts && parseBfmrNotice(p.senders, p.subject, p.body)) return { ...bare('BuyingGroup'), bfmrNotice: true };
    // A known group sent something none of the parsers above reads. It still stays in the inbox and is not imported;
    // the caller is only told, so a kind of mail that keeps arriving can be reported instead of dropped unseen.
    if (opts.bgReceipts && !ACCOUNT_MAIL.test(`${p.subject}\n${p.body.slice(0, 600)}`)) opts.onUnparsed?.({ group: groupOf(p.senders) ?? 'other', subject: p.subject, body: p.body, date: date0 });
    return null;
  }
  // A Costco eGift delivery email carries the per-order delivery link.
  const egift = extractEgiftDelivery({
    html, text: `${plain}\n${htmlText}`, parsedOrderNumber: p.orderNumber,
    toAddress: sentTo,
    inbox,
  });
  const labelParse = parseWalmartReturnLabel({ platform: p.platform, subject: p.subject, body: p.body, html, orderNumber: p.orderNumber });
  // Metadata only: parsed rows are cached across polls, so the PDF bytes are fetched again when saved.
  const labelPdfs = labelParse ? labelPdfMeta(pickLabelPdfs(parsed.attachments)) : [];
  const returnLabel = labelParse && { ...labelParse, ...(labelPdfs.length ? { labelPdfs } : {}) };
  // The text part keeps the plain link; the HTML part is the fallback (parseAmazonReturnEmail reads both).
  const amazonReturn = parseAmazonReturnEmail({ subject: p.subject, ...(originalFrom ? { originalFrom } : {}), authenticatedFromDomain: directDmarcPassFromParsed(parsed), body: parsed.text || p.body, html, receivedAt: parsed.date ?? new Date() });
  // An undeliverable package is a cancel (p.cancel.undeliverable), never a return.
  const amazonReturnEvent = p.platform === 'Amazon' && !p.cancel?.undeliverable
    ? parseAmazonReturnEvent({ subject: p.subject, body: parsed.text || p.body, html, messageId: parsed.messageId ?? String(id), receivedAt: parsed.date ?? new Date() })
    : null;
  if (opts.shared && !isOrderEmail(p) && !egift && !uberLink && !amazonGift && !cashstarGift) return null;

  // A forward's own Date is when it was forwarded; the retailer's is in the
  // forwarded header block. Ignore one that is later than the forward.
  const { date, source: dateSource } = chooseEmailDate({
    outer: parsed.date,
    inner: p.date,
    innerParsed: p.date ? parseHeaderDate(p.date) : null,
    forwarded: p.forwarded || /^\s*(?:(?:fwd?|fw)\s*:\s*)+/i.test(parsed.subject ?? ''),
  });

  const recipients = [...p.recipients];
  for (const a of emailAddresses(opts.envelopeTo).reverse()) {
    if (!recipients.includes(a)) recipients.unshift(a);
  }

  // One order's expectation only: an email covering several orders does not say which package is whose.
  const expectedRange = date && !p.extraOrders?.length && (p.kind === 'delayed' || ((p.kind === 'ordered' || p.kind === 'shipped') && (p.platform === 'Amazon' || p.platform === 'Walmart')))
    ? parseExpectedDelivery(p.body, date) : null;
  const deliveredAt = egift && date ? emailDeliveredAt({ date: date.toISOString(), dateSource }) : null;
  return withUberLink(withEgiftDelivery({
    uid: id,
    messageId: parsed.messageId ?? String(id),
    subject: p.subject,
    from: p.from,
    date: date?.toISOString() ?? new Date().toISOString(),
    ...(date ? { dateSource } : { undated: true }),
    platform: p.platform,
    kind: p.kind,
    forwarded: p.forwarded,
    orderNumber: p.orderNumber,
    itemDescription: p.itemDescription,
    cost: p.cost,
    shippingAddress: p.shippingAddress,
    trackingNumbers: p.trackingNumbers,
    recipients,
    senders: p.senders,
    // The delivery link is a secret and this snippet goes to the browser: cut it out before slicing.
    rawSnippet: p.body.replace(EGIFT_URL_RE, '[eGift link]').replace(UBER_URL_RE, '[Uber link]').replace(AMAZON_GC_URL_RE, '[Amazon link]').replace(CASHSTAR_URL_RE, '[CashStar link]').replace(/\s+/g, ' ').trim().slice(0, 300),
    ...(p.cancel ? { cancel: p.cancel } : {}),
    ...(p.refund ? { refund: p.refund } : {}),
    ...(p.delay ? { delay: p.delay } : {}),
    ...(p.action ? { action: p.action } : {}),
    ...(expectedRange ? { expected: { start: expectedRange.start.toISOString().slice(0, 10), end: expectedRange.end.toISOString().slice(0, 10) } } : {}),
    ...(p.extraOrders?.length ? { extraOrders: p.extraOrders } : {}),
    ...(boxUnits ? { boxUnits } : {}),
    ...(p.payment ? { payment: p.payment } : {}),
    ...(p.orderLink ? { orderLink: p.orderLink } : {}),
    ...(p.merchandiseSubtotal != null ? { merchandiseSubtotal: p.merchandiseSubtotal } : {}),
    ...(p.paymentLast4 ? { paymentLast4: p.paymentLast4 } : {}),
    ...(p.amazonReward ? { amazonReward: p.amazonReward } : {}),
    ...(returnLabel ? { returnLabel } : {}),
    ...(amazonReturn ? { amazonReturn } : {}),
    ...(amazonReturnEvent ? { amazonReturnEvent } : {}),
    ...(!returnLabel && !amazonReturn && !amazonReturnEvent && parseRetailNotice(p.platform, p.kind, p.subject) ? { retailNotice: true as const } : {}),
  }, egift ? { ...egift, ...(deliveredAt ? { deliveredAt } : {}) } : null), uberLink, amazonGift, cashstarGift);
}
