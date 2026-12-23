// Parser for Amazon's "Your Payments" transactions page
// (https://www.amazon.com/cpe/yourpayments/transactions, or ?transactionTag=<order#> for one order).
// Pure: page HTML (or its text) in, charge rows out. The page lists, under a date heading, each charge or refund with
// the card ("Visa ending in 1234"), the amount and the order number ("Order #111-0000000-0000001"). The page as captured
// in Dec 2026 dates every row instead: "Dec 5, 2026·AMZN Mktp US", the card ("Prime Visa••••1234"), the order, the
// signed amount and the status (Pending, Charged, Refunded).
//
// A checkpoint, sign-in or "are you human" page yields no rows and a fixed reason. Nothing here tries to get past one,
// and callers must not retry in a loop (lib/books/bank/amazonCharges.ts records the reason and stops).

export type PaymentStatus = 'charged' | 'refunded';
export type PaymentRow = { orderNumber: string; chargedAt: string; amountCents: number; cardLast4: string; status: PaymentStatus };
/**
 * checkpoint: captcha / "not a robot" / verification; sign-in: login page; no-rows: a normal page with no readable charge;
 * layout: an order number or amount comes before the first card of a day, so rows would pair the wrong fields (nothing kept).
 */
export type PaymentsReason = 'checkpoint' | 'sign-in' | 'no-rows' | 'layout';
export type PaymentsParse = { rows: PaymentRow[]; reason: PaymentsReason | null; skipped: number; unsigned: number; unreadCard: number };

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// Physical orders (111-1234567-1234567) and digital ones (D01-1234567-1234567).
const ORDER_RE = /\b((?:\d{3}|D01)-\d{7}-\d{7})\b/g;
const DATE_RE = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\b/g;
// "Visa ending in 1234", "ending in ****1234", "Visa ****1234", "Visa x1234", "Visa •••• 1234"; a text copy keeps these as typed.
const CARD_RE = /ending\s+in\s*[*•·x.…]{0,8}\s*(\d{4})\b|(?:[*•·]\s*){2,}(\d{4})\b/gi;
// A copied row of a payment that is not on a card ("Gift Card", "Amazon Gift Card Balance", "Rewards Points", "Promotional
// Credit" and the like, alone on a line) ends the row before it, so its amount and order cannot join the previous card's.
const NONCARD_RE = /^[ \t]*(?:Amazon\s+)?(?:Gift\s+Card(?:\s+Balance)?|Rewards?\s+Points?|Points|(?:Promotional|Store|Amazon)\s+Credits?|Balance)[ \t]*$/gim;
const AMOUNT_RE = /([+\-−])?\s*\$\s*([\d,]+\.\d{2})/;

const CHECKPOINT_RE = /enter the characters you see|type the characters you see|not a robot|are you a human|i am human|verify you(?:'|’)re human|solve this puzzle|two-step verification|verification required|authentication required|approve the notification|unusual activity|automated access|validatecaptcha/i;
const SIGN_IN_RE = /sign[\s-]*in or create account|\bap_email\b|\bap_password\b/i;

/** Page HTML as plain text, one line per block element. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(div|p|li|tr|h\d|section|span)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    // One pass, so "&amp;#36;" stays "&#36;" (decoding &amp; first would decode it twice).
    .replace(/&(nbsp|#160|amp|#36);/g, (_, e: string) => (e === 'amp' ? '&' : e === '#36' ? '$' : ' '))
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n[ \n]*/g, '\n')
    .trim();
}

/** A heading date as YYYY-MM-DD. Without a year, the latest such day that is not after `now`. */
export function dateIso(month: string, day: number, year: number | null, now: Date): string | null {
  const m = MONTHS.findIndex(n => n.startsWith(month.toLowerCase().slice(0, 3)));
  if (m < 0 || day < 1 || day > 31) return null;
  let y = year ?? now.getUTCFullYear();
  const make = (yy: number) => new Date(Date.UTC(yy, m, day));
  let d = make(y);
  if (year == null && d.getTime() > now.getTime() + 86400000) { y -= 1; d = make(y); }
  if (d.getUTCMonth() !== m || d.getUTCDate() !== day) return null; // Feb 30 and the like
  return d.toISOString().slice(0, 10);
}

/** Why this page is not the transactions list, or null. A fixed reason; never a hint for getting past it. */
export function paymentsBlock(text: string, html = ''): 'checkpoint' | 'sign-in' | null {
  if (CHECKPOINT_RE.test(text) || CHECKPOINT_RE.test(html)) return 'checkpoint';
  if (SIGN_IN_RE.test(text) || SIGN_IN_RE.test(html)) return 'sign-in';
  return null;
}

/**
 * Rows from the page. Under each date heading, a row starts at its card marker and runs to the next one; it needs exactly
 * one order number, an amount and the card. A row naming several orders (one charge for many) cannot be attributed to
 * one order, so it is counted in `skipped` (so is an order number that is not Amazon's, like an Amazon Pay one); a row
 * whose status line says Pending is left for a later day, not counted (a page of only those is not a miss); an amount with no sign (and no "Refund") is counted
 * in `unsigned`; a day with an order or amount but no card marker (a card shown as "Mastercard 2222") is counted in
 * `unreadCard`, one per order. "Refund" in the row text makes it a refund; the amount is stored positive.
 */
export function parseAmazonPayments(page: string, now: Date = new Date()): PaymentsParse {
  // A tag name followed by a space, "/" or ">": bounded per "<", so a page of "<a<a<a..." stays linear.
  const isHtml = /<\/?[a-z][a-z0-9]*[\s/>]/i.test(page);
  // A select-all copy: CRLF line ends and no-break spaces.
  const text = isHtml ? htmlToText(page) : page.replace(/\r\n?/g, '\n').replace(/[\u00a0\u2007\u202f]/g, ' ');
  const block = paymentsBlock(text, isHtml ? page : '');
  if (block) return { rows: [], reason: block, skipped: 0, unsigned: 0, unreadCard: 0 };

  // Split into sections at each date heading.
  const heads: { at: number; end: number; iso: string | null }[] = [];
  for (const m of text.matchAll(DATE_RE)) {
    // A heading is a line that is only the date, or the date, "·" and the merchant (one date per row). The merchant is
    // left out of the row.
    const ls = text.lastIndexOf('\n', m.index!) + 1;
    const le = text.indexOf('\n', m.index!); const lineEnd = le < 0 ? text.length : le;
    const rest = text.slice(ls, lineEnd).trim().replace(/^(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+/i, '').replace(/[,.]/g, '');
    const date = m[0].replace(/[,.]/g, '').trim();
    if (rest !== date && !(rest.startsWith(date) && /^\s*·/.test(rest.slice(date.length)))) continue;
    heads.push({ at: ls, end: lineEnd, iso: dateIso(m[1], Number(m[2]), m[3] ? Number(m[3]) : null, now) });
  }
  const rows: PaymentRow[] = [];
  const seen = new Set<string>();
  let skipped = 0, unsigned = 0, unreadCard = 0, misordered = false, pending = 0;
  heads.forEach((h, i) => {
    const sec = text.slice(h.end, i + 1 < heads.length ? heads[i + 1].at : text.length);
    const cardStarts = [...sec.matchAll(CARD_RE)];
    // Cut points: every card marker, plus non-card payment lines (their text belongs to no row we keep).
    const starts = [...cardStarts, ...sec.matchAll(NONCARD_RE)].sort((a, b) => a.index! - b.index!);
    // Rows are cut at each card. If an order number or an amount sits before the day's first card, the page puts those
    // fields ahead of the card, and every cut would pair one row's card and amount with the next row's order.
    if (starts.length && (new RegExp(ORDER_RE.source).test(sec.slice(0, starts[0].index!)) || AMOUNT_RE.test(sec.slice(0, starts[0].index!)))) misordered = true;
    // No card marker and no non-card line all day: its orders and amounts belong to a card we cannot read. Counted, not lost.
    if (!starts.length) {
      const n = new Set([...sec.matchAll(ORDER_RE)].map(o => o[1])).size;
      if (n || AMOUNT_RE.test(sec)) unreadCard += Math.max(n, 1);
    }
    starts.forEach((c, j) => {
      if (c[1] == null && c[2] == null) return; // a non-card cut
      const seg = sec.slice(c.index!, j + 1 < starts.length ? starts[j + 1].index! : sec.length);
      // Read once Amazon shows it Charged: a pending date or amount can still change, and a stale copy beside the final
      // row would make their bank row fit two charges, so it would never be linked.
      if (/^[ \t]*Pending[ \t]*$/im.test(seg)) { pending++; return; }
      const orders = [...new Set([...seg.matchAll(ORDER_RE)].map(o => o[1]))];
      const amts = [...seg.matchAll(new RegExp(AMOUNT_RE.source, 'g'))];
      const amt = amts[0];
      // A second amount between the first one and the order means the order belongs to that other amount.
      const orderAt = seg.search(new RegExp(ORDER_RE.source));
      const muddled = !!amt && amts.some((a, k) => k > 0 && a.index! < orderAt);
      // Sign or the word "Refund" says which way the money went; with neither, it cannot be told (not guessed).
      const refunded = /refund/i.test(seg) || amt?.[1] === '+';
      if (orders.length !== 1 || !amt || !h.iso || muddled) { skipped++; return; }
      if (!refunded && !amt[1]) { unsigned++; return; } // no +/- sign and no "Refund": not guessed
      const cents = Math.round(Number(amt[2].replace(/,/g, '')) * 100);
      if (!(cents > 0)) { skipped++; return; }
      const row: PaymentRow = {
        orderNumber: orders[0], chargedAt: h.iso, amountCents: cents, cardLast4: c[1] ?? c[2],
        status: refunded ? 'refunded' : 'charged',
      };
      const key = [row.orderNumber, row.chargedAt, row.amountCents, row.cardLast4, row.status].join('|');
      if (seen.has(key)) return; // the same row twice (matches the table's unique key)
      seen.add(key); rows.push(row);
    });
  });
  if (misordered) return { rows: [], reason: 'layout', skipped: skipped + unsigned + unreadCard + rows.length, unsigned: 0, unreadCard: 0 }; // a misread layout: nothing is kept, so a sign or a card is not the issue
  // Only pending rows is a healthy page read too early, not a miss (no reason, so its page is not kept as the last miss).
  return { rows, reason: rows.length || pending ? null : 'no-rows', skipped, unsigned, unreadCard };
}
