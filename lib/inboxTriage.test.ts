import { test } from 'node:test';
import assert from 'node:assert/strict';
import { senderDomain, redactForTriage, parseTriageResult, matchesIgnoreRule, normalizeDomain, safeIgnoreRule, cleanRuleSubject, planAutoTriage, isPendingRow, submitErrorKind, submitStep, cutChars, triageRef, triageDigestLine, TRIAGE_SYSTEM, dataUnused, heldCancel, triageMatched, triageCandidates, recognizedIds, triageGroup, safeIngestKind, guardRefund, isReviewReportable, reviewReportCutoff, reportSignalFor, REVIEW_REPORT_WAIT_MS, handledByGiftIngest } from './inboxTriage.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';
import { lineLooksPrivate, MAX_LINE_CHARS } from './digestPrivate.ts';

const redact = (text: string, subject = '') => redactForTriage({ fromDomain: 'shop.example.com', subject, text });
const body = (out: string) => out.slice(out.indexOf('\n\n') + 2);

test('senderDomain reads the address in a display-name header', () => {
  assert.equal(senderDomain('Klarna <no-reply@klarna.com>'), 'klarna.com');
  assert.equal(senderDomain('"Pat Example" <Pat@Mail.Example.COM>'), 'mail.example.com');
  assert.equal(senderDomain('bills@example.com'), 'example.com');
  assert.equal(senderDomain('no address here'), '');
  assert.equal(senderDomain(''), '');
});

test('the redacted message starts with the domain and subject', () => {
  assert.equal(redactForTriage({ fromDomain: 'klarna.com', subject: 'Your statement', text: 'Hello' }), 'From domain: klarna.com\nSubject: Your statement\n\nHello');
});

test('email addresses become [email], in the subject too', () => {
  const out = redact('Write to jane.doe@example.com now', 'Re: jane@example.com');
  assert.equal(body(out), 'Write to [email] now');
  assert.ok(out.includes('Subject: Re: [email]\n'));
});

test('links become [link domain] and keep the sentence punctuation', () => {
  assert.equal(body(redact('See https://www.example.com/track?id=1 today.')), 'See [link example.com] today.');
  assert.equal(body(redact('Visit https://example.com/a.')), 'Visit [link example.com].');
});

test('phone numbers become [phone]', () => {
  assert.equal(body(redact('Call (555) 123-4567 or 555-987-6543.')), 'Call [phone] or [phone].');
});

test('runs of six or more digits become [number], with spaces or dashes inside', () => {
  assert.equal(body(redact('Order 123456 and 4111 1111 1111 1111 ref 99-88-77.')), 'Order [number] and [number] ref [number].');
  assert.equal(body(redact('Order 12345 is small')), 'Order 12345 is small');
});

test('a line that starts like a street address becomes [address]', () => {
  assert.equal(body(redact('Ship to:\n123 Main St\nApt 4')), 'Ship to: [address] Apt 4');
  assert.equal(body(redact('1600 Pennsylvania Ave NW\nWashington')), '[address] Washington');
  assert.equal(body(redact('3 items shipped')), '3 items shipped');
});

test('the name after a greeting at the start of a line becomes [name]', () => {
  assert.equal(body(redact('Hi Alex,\nHello Jamie Lee,\nDear Sam\nYour order')), 'Hi [name], Hello [name], Dear [name] Your order');
});

test('amounts, dates and merchant names survive', () => {
  const text = 'Total: $1,234.56 charged on 2026-11-28 by Acme Store. Due Dec 5, 2026. Paid 12 Nov 2026 and Nov 28 2026.';
  assert.equal(body(redact(text)), text);
});

test('whitespace is collapsed and the body is cut to 4000 characters', () => {
  assert.equal(body(redact('a  b\n\n\tc')), 'a b c');
  assert.equal(body(redact('word '.repeat(2000))).length, 4000);
});

test('card numbers split by nbsp, double spaces, dots or slashes become [number]', () => {
  assert.equal(body(redact('Card: 6035 3201 2345 6789')), 'Card: [number]');
  assert.equal(body(redact('4111  1111  1111  1111')), '[number]');
  assert.equal(body(redact('4111.1111.1111.1111')), '[number]');
  assert.equal(body(redact('4111/1111/1111/1111')), '[number]');
  assert.equal(body(redact('Card 4111\n1111\n1111\n1111')), 'Card [number]');
});

test('d/m/y dates and prices next to small numbers survive the wider number rule', () => {
  assert.equal(body(redact('Shipped 11/28/2026 and 3/4/26.')), 'Shipped 11/28/2026 and 3/4/26.');
  assert.equal(body(redact('Qty 10 19.99 each')), 'Qty 10 19.99 each');
});

test('labelled PINs, security codes and claim codes become [code]', () => {
  assert.equal(body(redact('PIN: 4821')), 'PIN [code]');
  assert.equal(body(redact('Security code 731')), 'Security code [code]');
  assert.equal(body(redact('Access number 55210')), 'Access number [code]');
  assert.equal(body(redact('Claim code: AQ7X-KRBNZK-49PL')), 'Claim code [code]');
  assert.equal(body(redact('Your passcode is 9921 today')), 'Your passcode [code] today');
  assert.equal(body(redact('Redemption code: ABCDEFGH')), 'Redemption code [code]');
  assert.equal(body(redact('CVV 123')), 'CVV [code]');
  assert.equal(body(redact('A PIN is required')), 'A PIN is required');
});

test('a token of 8+ letters and digits becomes [code], plain words and small numbers stay', () => {
  assert.equal(body(redact('Gift AQ7X-KRBNZK-49PL here')), 'Gift [code] here');
  assert.equal(body(redact('Use XK29PLM8Q1 at checkout')), 'Use [code] at checkout');
  assert.equal(body(redact('Order A1B2 from Acme and 12345')), 'Order A1B2 from Acme and 12345');
});

test('street addresses are found anywhere, with numbered streets and more suffixes', () => {
  assert.equal(body(redact('Ship to: Jane Doe, 123 Main St, Springfield, IL 62704')), 'Ship to: [name], [address], Springfield, [address]');
  for (const a of ['350 5th Ave', '123 W 42nd St', '12 Oak Pkwy', '9 Elm Cir', '5 Pine Ter', '8 Bay Trl', '77 Ridge Hwy', '4 Market Sq', '6 Park Loop']) {
    assert.equal(body(redact(a)), '[address]', a);
  }
  assert.equal(body(redact('Sent to 22 Baker Street today')), 'Sent to [address] today');
});

test('greetings: comma, titles and accented names', () => {
  assert.equal(body(redact('Hello, Jane')), 'Hello [name]');
  assert.equal(body(redact('Hi, Jane,')), 'Hi [name],');
  assert.equal(body(redact('Dear Mr. Smith,')), 'Dear [name],');
  assert.equal(body(redact('Hi Émilie')), 'Hi [name]');
  assert.equal(body(redact('Hi Zoë')), 'Hi [name]');
});

test('phones with dots or a country code, and links with no scheme', () => {
  assert.equal(body(redact('Tel.555.123.4567')), 'Tel.[phone]');
  assert.equal(body(redact('1.555.123.4567')), '[phone]');
  assert.equal(body(redact('Call +1 555 123 4567 now')), 'Call [phone] now');
  assert.equal(body(redact('See klarna.com/r/Ab12Cd34Ef now')), 'See [link klarna.com] now');
});

test('a mail that htmlToText returns as one line is still redacted', () => {
  const one = 'Hi Jane, Order shipped. Hello Jane, thanks. Ship to: Jane Doe, 350 5th Ave, New York, NY 10001. Call 555-123-4567. PIN: 4821';
  assert.equal(body(redact(one)), 'Hi [name], Order shipped. Hello [name], thanks. Ship to: [name], [address], New York, [address]. Call [phone]. PIN [code]');
});

test('the system prompt names the placeholders and the answer keys', () => {
  for (const s of ['[number]', '[code]', 'ignore_rule', 'ingest_kind', 'recommend']) assert.ok(TRIAGE_SYSTEM.includes(s), s);
});

const good = {
  category: 'bill', recommend: 'ingest', reason: 'A lease bill', ignore_rule: null, ingest_kind: 'lease bill',
  fields: { 'amount due': '$40.00', pages: 5 },
};

test('parseTriageResult accepts a good answer', () => {
  assert.deepEqual(parseTriageResult(good), {
    category: 'bill', recommend: 'ingest', reason: 'A lease bill', ignoreRule: null, ingestKind: 'lease bill',
    fields: { 'amount due': '$40.00', pages: '5' },
  });
  assert.deepEqual(parseTriageResult({ category: 'marketing', recommend: 'ignore', reason: 'Promo', ignore_rule: { from_domain: 'Mail.Example.com', subject_contains: ' sale ' }, ingest_kind: null, fields: {} }), {
    category: 'marketing', recommend: 'ignore', reason: 'Promo', ignoreRule: { fromDomain: 'mail.example.com', subjectContains: 'sale' }, ingestKind: null, fields: {},
  });
});

test('parseTriageResult drops unknown keys and cuts long strings', () => {
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v']));
  const r = parseTriageResult({ ...good, extra: 'x', reason: 'x'.repeat(300), fields: { ['k'.repeat(60)]: 'v'.repeat(300), ...many } });
  assert.ok(r);
  assert.deepEqual(Object.keys(r).sort(), ['category', 'fields', 'ignoreRule', 'ingestKind', 'reason', 'recommend']);
  assert.equal(r.reason.length, 200);
  assert.equal(Object.keys(r.fields).length, 12);
  assert.equal(r.fields['k'.repeat(40)].length, 120);
});

test('parseTriageResult rejects wrong types', () => {
  assert.equal(parseTriageResult({ ...good, category: 'spam' }), null);
  assert.equal(parseTriageResult({ ...good, recommend: 5 }), null);
  assert.equal(parseTriageResult({ ...good, reason: undefined }), null);
  assert.equal(parseTriageResult({ ...good, fields: ['a'] }), null);
  assert.equal(parseTriageResult({ ...good, ignore_rule: 'klarna.com' }), null);
  assert.equal(parseTriageResult({ ...good, ignore_rule: { from_domain: 3 } }), null);
  assert.equal(parseTriageResult({ ...good, ingest_kind: 7 }), null);
});

test('parseTriageResult rejects anything that is not an object', () => {
  for (const v of [null, undefined, 'text', 5, true, [], [good]]) assert.equal(parseTriageResult(v), null);
});

test('matchesIgnoreRule: exact and parent domain, optional subject, no look-alike domains', () => {
  const rules = [{ fromDomain: 'klarna.com', subjectContains: null }];
  assert.equal(matchesIgnoreRule(rules, 'klarna.com', 'Hi'), true);
  assert.equal(matchesIgnoreRule(rules, 'mail.klarna.com', 'Hi'), true);
  assert.equal(matchesIgnoreRule(rules, 'notklarna.com', 'Hi'), false);
  assert.equal(matchesIgnoreRule(rules, 'klarna.com.evil.example', 'Hi'), false);
  assert.equal(matchesIgnoreRule(rules, '', 'Hi'), false);
  const sub = [{ fromDomain: 'klarna.com', subjectContains: 'Weekly Deals' }];
  assert.equal(matchesIgnoreRule(sub, 'klarna.com', 'your weekly deals are here'), true);
  assert.equal(matchesIgnoreRule(sub, 'klarna.com', 'Your statement'), false);
  assert.equal(matchesIgnoreRule([], 'klarna.com', 'Hi'), false);
});

test('normalizeDomain strips "@", schemes, paths and ports, and rejects non-domains', () => {
  assert.equal(normalizeDomain('@klarna.com'), 'klarna.com');
  assert.equal(normalizeDomain('https://Klarna.com'), 'klarna.com');
  assert.equal(normalizeDomain('https://mail.klarna.com:443/x?y=1'), 'mail.klarna.com');
  assert.equal(normalizeDomain('no-reply@klarna.com.'), 'klarna.com');
  for (const bad of ['com', '', 'a b.com', 'not a domain', '.com', 'x.c']) assert.equal(normalizeDomain(bad), '', bad);
});

test('safeIgnoreRule: the model may only narrow the sender domain', () => {
  const row = (fromDomain: string, ruleFromDomain: string | null, ruleSubject: string | null = null) => ({ fromDomain, ruleFromDomain, ruleSubject });
  // Too broad or unrelated: the sender's own domain, no subject.
  assert.deepEqual(safeIgnoreRule(row('deals.shop.com', 'com', 'Summer Sale')), { fromDomain: 'deals.shop.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('mail.klarna.com', 'paypal.com', 'Summer Sale')), { fromDomain: 'mail.klarna.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('mail.example.co.uk', 'co.uk')), { fromDomain: 'mail.example.co.uk', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('mail.gmail.com', 'gmail.com')), { fromDomain: 'mail.gmail.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('shop.com', 'deals.shop.com')), { fromDomain: 'shop.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('notshop.com', 'shop.com')), { fromDomain: 'notshop.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('shop.com', null)), { fromDomain: 'shop.com', subjectContains: null });
  // The sender's domain or a parent of it is kept, with the subject.
  assert.deepEqual(safeIgnoreRule(row('deals.shop.com', 'shop.com', ' Summer Sale ')), { fromDomain: 'shop.com', subjectContains: 'Summer Sale' });
  assert.deepEqual(safeIgnoreRule(row('klarna.com', '@klarna.com')), { fromDomain: 'klarna.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('klarna.com', 'https://klarna.com', 'Weekly Deals')), { fromDomain: 'klarna.com', subjectContains: 'Weekly Deals' });
  // Nothing safe to ignore.
  for (const own of ['', 'gmail.com', 'co.uk', 'com', 'proton.me']) assert.equal(safeIgnoreRule(row(own, own || null)), null, own);
});

test('submitErrorKind: any HTTP status but 401, 403 and 429 is about this message; null and odd values do not throw', () => {
  for (const s of [400, 413, 422, 500, 503]) assert.deepEqual(submitErrorKind({ status: s }), { kind: 'rejected', status: s });
  for (const s of [401, 403, 429]) assert.deepEqual(submitErrorKind({ status: s }), { kind: 'stop', status: s });
  for (const e of [null, undefined, 'boom', new Error('x'), { status: '413' }, { status: 0 }, 5]) assert.deepEqual(submitErrorKind(e), { kind: 'stop', status: null });
});

test('submitStep: fail one message, park two refused the same way in a row, stop on a queue problem', () => {
  assert.deepEqual(submitStep({ status: 422 }, null), { action: 'fail', status: 422 });
  assert.deepEqual(submitStep({ status: 422 }, 413), { action: 'fail', status: 422 });
  assert.deepEqual(submitStep({ status: 422 }, 422), { action: 'park', status: 422 });
  for (const e of [{ status: 429 }, { status: 401 }, { status: 403 }, new Error('connection reset')]) assert.equal(submitStep(e, 422).action, 'stop');
});

test('senderDomain of a bare address is its domain, never a display name', () => {
  assert.equal(senderDomain('alerts@evil.example'), 'evil.example');
});

test('senderDomain takes the text after the last @ and refuses quotes and a second @', () => {
  assert.equal(senderDomain('"service@paypal.com"@evil.example'), '');
  assert.equal(senderDomain('a@b.example@evil.example'), '');
  assert.equal(senderDomain('alerts@Evil.Example'), 'evil.example');
  assert.equal(senderDomain('"service@paypal.com" <x@evil.example>'), 'evil.example');
});

test('hidden characters, odd dashes and full-width digits do not hide a number, phone, email or address', () => {
  assert.equal(body(redact('6035‑3201‑2345‑6789')), '[number]');
  assert.equal(body(redact('555‑123‑4567')), '[phone]');
  assert.equal(body(redact('jane​@example.com')), '[email]');
  assert.equal(body(redact('123​ Main St')), '[address]');
  assert.equal(body(redact('4111 - 1111 - 1111 - 1111')), '[number]');
  assert.equal(body(redact('６０３５ ３２０１ ２３４５ ６７８９')), '[number]');
  assert.equal(body(redact('4111− 1111– 1111— 1111')), '[number]');
});

test('labelled secrets lose the value however the label is written', () => {
  const cases: Array<[string, string]> = [
    ['PIN Number: 4821', 'PIN Number [code]'],
    ['Your PIN is: 4821', 'Your PIN [code]'],
    ['Security Code (CVV): 731', 'Security Code [code]'],
    ['Access Number - 55210', 'Access Number [code]'],
    ['PIN=4821', 'PIN [code]'],
    ['Verification code: 4821', 'Verification code [code]'],
    ['Your code: 4821', 'Your code [code]'],
    ['Gift card code: 7731', 'Gift card code [code]'],
    ['Verification code for your order: 4821', 'Verification code [code]'],
    ['Your OTP is 884213', 'Your OTP [code]'],
    ['Claim code: AQ7X KRBNZK 49PL', 'Claim code [code]'],
    ['A PIN is required', 'A PIN is required'],
  ];
  for (const [input, want] of cases) assert.equal(body(redact(input)), want, input);
});

test('a run of three or more short groups with a digit becomes [code]', () => {
  assert.equal(body(redact('XQ7K 9LMP 2WRT 4HJN')), '[code]');
  assert.equal(body(redact('Key XQ7K-9LMP-2WRT done')), 'Key [code] done');
  assert.equal(body(redact('ACME STORE SALE')), 'ACME STORE SALE');
  assert.equal(body(redact('xq7k 9lmp 2wrt')), 'xq7k 9lmp 2wrt');
});

test('addresses: longer street names, no-suffix streets, PO boxes and a written-out state', () => {
  for (const a of ['123 Martin Luther King Jr Blvd', '456 Avenue of the Americas', '1 Broadway', 'PO Box 1234', 'P.O. Box 77']) {
    assert.equal(body(redact(a)), '[address]', a);
  }
  assert.equal(body(redact('Springfield, Illinois 62704')), 'Springfield, [address]');
  assert.equal(body(redact('2 items on the way')), '2 items on the way');
});

test('names outside a greeting: after a label, mid-line greetings, lower case, accents, subjects', () => {
  const cases: Array<[string, string]> = [
    ['Bill to: Jane Doe', 'Bill to: [name]'],
    ['Deliver to Jane Doe, 5 Elm St', 'Deliver to [name], [address]'],
    ['Cardholder: JANE DOE', 'Cardholder: [name]'],
    ['Recipient: Jane Q Public', 'Recipient: [name]'],
    ['Sold to Jane Doe', 'Sold to [name]'],
    ['Name: Jane Doe', 'Name: [name]'],
    ['Attn: Jane Doe, Accounts', 'Attn: [name], Accounts'],
    ['ACME Store Hi Jane, your order shipped', 'ACME Store Hi [name], your order shipped'],
    ['Hi jane,', 'Hi [name],'],
    ['Hi Émilie Dubois,', 'Hi [name],'],
    ['Delivered to your door', 'Delivered to your door'],
  ];
  for (const [input, want] of cases) assert.equal(body(redact(input)), want, input);
  for (const t of ['Ship to: Jane Doe, 123 Main St, Springfield, IL 62704', 'ACME Store Hi Jane, your order shipped', 'Hi Émilie Dubois,']) {
    const out = redact(t);
    assert.ok(!/Jane|Doe|milie|Dubois|́/.test(out), out);
  }
  assert.ok(redact('x', 'Jane, your cart is waiting').includes('Subject: [name], your cart is waiting\n'));
  assert.ok(redact('x', 'Hurry, sale ends').includes('Subject: Hurry, sale ends\n'));
});

test('the account\'s own names and address rules are removed whole-word and in any case', () => {
  const out = redactForTriage({ fromDomain: 'shop.example.com', subject: 'For the Hendersons', text: 'Delivered to the Hendersons at Maple Hall, thanks' }, ['hendersons', 'MAPLE  hall', 'ab']);
  assert.ok(out.includes('Subject: For the [name]\n'));
  assert.equal(body(out), 'Delivered to the [name] at [name], thanks');
  assert.equal(body(redact('Hendersonville is fine')), 'Hendersonville is fine');
  assert.equal(body(redactForTriage({ fromDomain: 'x.example', subject: '', text: 'Hendersonville' }, ['henderson'])), 'Hendersonville');
});

test('8+ character codes need two digits and two letters, and dates and versions are not codes', () => {
  assert.equal(body(redact('Due 28-Nov-2026')), 'Due 28-Nov-2026');
  assert.equal(body(redact('COVID-19 update')), 'COVID-19 update');
  assert.equal(body(redact('Ref ABC-2026 and A1B2C3D4E5')), 'Ref ABC-2026 and [code]');
  assert.equal(body(redact('Use XK29PLM8Q1 now')), 'Use [code] now');
});

test('safeIgnoreRule: a public suffix is never a rule, whatever its depth', () => {
  const row = (fromDomain: string, ruleFromDomain: string | null, ruleSubject: string | null = null) => ({ fromDomain, ruleFromDomain, ruleSubject });
  assert.deepEqual(safeIgnoreRule(row('news.tienda.com.mx', 'com.mx', 'Summer Sale')), { fromDomain: 'news.tienda.com.mx', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('news.tienda.com.mx', 'tienda.com.mx', 'Summer Sale')), { fromDomain: 'tienda.com.mx', subjectContains: 'Summer Sale' });
  assert.deepEqual(safeIgnoreRule(row('shop.myshopify.com', 'myshopify.com', 'Sale')), { fromDomain: 'shop.myshopify.com', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('a.b.shop.co.za', 'b.shop.co.za')), { fromDomain: 'b.shop.co.za', subjectContains: null });
  assert.deepEqual(safeIgnoreRule(row('a.b.shop.co.za', 'co.za')), { fromDomain: 'a.b.shop.co.za', subjectContains: null });
  for (const own of ['com.mx', 'co.za', 'com.sg', 'co.il', 'myshopify.com', 'github.io']) assert.equal(safeIgnoreRule(row(own, own)), null, own);
});

test('text is cut by code point: an emoji at the cut is kept whole or left out, never half', () => {
  assert.equal(cutChars('ab😀cd', 3), 'ab😀');
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const out = redact('a'.repeat(3999) + '😀😀', 'a'.repeat(299) + '😀b');
  assert.equal(out.split('\n')[1], `Subject: ${'a'.repeat(299)}😀`);
  assert.equal(body(out), `${'a'.repeat(3999)}😀`);
  assert.ok(!lone.test(out));
});

test('triageRef fits the queue ref rule and is stable', () => {
  const ref = triageRef('msg-1');
  assert.match(ref, /^[A-Za-z0-9._:-]{1,64}$/);
  assert.equal(ref, triageRef('msg-1'));
  assert.notEqual(ref, triageRef('msg-2'));
  assert.match(triageRef('x'.repeat(500) + ' <odd/id>'), /^[A-Za-z0-9._:-]{1,64}$/);
});

test('triageDigestLine: reports what handled itself and what is left, and asks for nothing', () => {
  assert.equal(triageDigestLine({ found: 0, ignore: 0, ingest: 0, review: 0 }), null);
  assert.equal(triageDigestLine({ found: 5, ignore: 3, ingest: 2, review: 0 }), 'Inbox triage handled itself: 3 dismissed, 2 queued for a parser.');
  assert.equal(triageDigestLine({ found: 4, ignore: 3, ingest: 0, review: 1 }), 'Inbox triage handled itself: 3 dismissed, 1 left for review.');
  assert.equal(triageDigestLine({ found: 1, ignore: 0, ingest: 0, review: 1 }), 'Inbox triage handled itself: 1 left for review.');
});

test('triageDigestLine passes the queue privacy check and fits', () => {
  for (const c of [{ found: 3, ignore: 2, ingest: 1, review: 0 }, { found: 99999, ignore: 33333, ingest: 33333, review: 33333 }]) {
    const line = triageDigestLine(c)!;
    assert.equal(lineLooksPrivate(line), false, line);
    assert.ok(Array.from(line).length <= MAX_LINE_CHARS);
  }
});

const rrow = (fromDomain: string, ruleFromDomain: string | null, ruleSubject: string | null = null) => ({ fromDomain, ruleFromDomain, ruleSubject });

test('safeIgnoreRule: a shared domain (it also carries recognized mail) needs a subject', () => {
  const shared = ['forwarder.example.com'];
  assert.equal(safeIgnoreRule(rrow('forwarder.example.com', 'forwarder.example.com'), shared), null);
  assert.equal(safeIgnoreRule(rrow('forwarder.example.com', null, null), shared), null);
  assert.equal(safeIgnoreRule(rrow('forwarder.example.com', 'example.com', 'IPHONE'), shared), null, 'shorter than 8 characters');
  assert.deepEqual(safeIgnoreRule(rrow('forwarder.example.com', 'forwarder.example.com', 'Weekly IPHONE DUO deals'), shared), { fromDomain: 'forwarder.example.com', subjectContains: 'Weekly IPHONE DUO deals' });
  // A rule on the parent would also cover a shared subdomain.
  assert.equal(safeIgnoreRule(rrow('mail.example.com', 'example.com'), shared), null);
  // Other domains are unaffected.
  assert.deepEqual(safeIgnoreRule(rrow('news.other.com', null), shared), { fromDomain: 'news.other.com', subjectContains: null });
});

test('cleanRuleSubject keeps the literal run before the first placeholder, at least 8 characters', () => {
  assert.equal(cleanRuleSubject('Your ticket: T-[number] has a response!'), 'Your ticket: T-');
  assert.equal(cleanRuleSubject('Order [number] shipped'), null);
  assert.equal(cleanRuleSubject('Hi [name], your code [code]'), null);
  assert.equal(cleanRuleSubject('  Weekly   deals  from [link example.com] '), 'Weekly deals from');
  assert.equal(cleanRuleSubject('Sale'), null);
  assert.equal(cleanRuleSubject(null), null);
  assert.equal(cleanRuleSubject('Price drop alert'), 'Price drop alert');
});

test('safeIgnoreRule: placeholders cut the subject and a too-short subject gives no rule, not a wider one', () => {
  assert.deepEqual(safeIgnoreRule(rrow('shop.example.com', 'shop.example.com', 'Your ticket: T-[number] has a response!')), { fromDomain: 'shop.example.com', subjectContains: 'Your ticket: T-' });
  assert.equal(safeIgnoreRule(rrow('shop.example.com', 'shop.example.com', 'Order [number]')), null);
  assert.equal(safeIgnoreRule(rrow('shop.example.com', 'shop.example.com', 'Sale')), null);
});

const arow = (o: Partial<Parameters<typeof planAutoTriage>[0][number]> & { id: number }) => ({
  status: 'done', decision: null, recommend: 'ignore', category: 'marketing', fromDomain: 'news.example.com', ruleFromDomain: 'news.example.com', ruleSubject: 'Weekly newsletter', ...o,
});

test('planAutoTriage: ignore is dismissed, ingest needs a parser, review stays undecided', () => {
  const plan = planAutoTriage([arow({ id: 1 }), arow({ id: 2, recommend: 'ingest', category: 'bill' }), arow({ id: 3, recommend: 'review' })], []);
  assert.deepEqual(plan.decisions, [{ id: 1, decision: 'dismissed' }, { id: 2, decision: 'needs_parser' }]);
});

test('planAutoTriage: decided, unanswered and failed rows are left alone', () => {
  const plan = planAutoTriage([arow({ id: 1, decision: 'kept' }), arow({ id: 2, status: 'pending' }), arow({ id: 3, status: 'failed' })], []);
  assert.deepEqual(plan, { decisions: [], rules: [] });
});

test('planAutoTriage: a rule only for marketing with a subject rule, never domain-only, never on a shared domain', () => {
  assert.deepEqual(planAutoTriage([arow({ id: 1 })], []).rules, [{ fromDomain: 'news.example.com', subjectContains: 'Weekly newsletter' }]);
  assert.deepEqual(planAutoTriage([arow({ id: 1, category: 'other' })], []).rules, []);
  assert.deepEqual(planAutoTriage([arow({ id: 1, ruleSubject: null })], []).rules, []);
  assert.deepEqual(planAutoTriage([arow({ id: 1, ruleSubject: 'Sale' })], []).rules, []);
  const shared = planAutoTriage([arow({ id: 1, ruleSubject: null })], [], ['news.example.com']);
  assert.deepEqual(shared.rules, []);
  assert.deepEqual(shared.decisions, [{ id: 1, decision: 'dismissed' }]);
});

test('planAutoTriage: each rule once, and a second backfill changes nothing', () => {
  const rows = [arow({ id: 1 }), arow({ id: 2 }), arow({ id: 3, ruleSubject: 'Another newsletter' })];
  const first = planAutoTriage(rows, []);
  assert.equal(first.decisions.length, 3);
  assert.deepEqual(first.rules, [{ fromDomain: 'news.example.com', subjectContains: 'Weekly newsletter' }, { fromDomain: 'news.example.com', subjectContains: 'Another newsletter' }]);
  // Apply it, then plan again over the same rows.
  const applied = rows.map(r => ({ ...r, decision: 'dismissed' }));
  assert.deepEqual(planAutoTriage(applied, first.rules), { decisions: [], rules: [] });
  // Undecided rows with the rules already stored plan no new rule.
  assert.deepEqual(planAutoTriage(rows, first.rules).rules, []);
});

test('isPendingRow: undecided review rows and needs_parser rows only', () => {
  assert.equal(isPendingRow({ status: 'done', decision: null, recommend: 'review' }), true);
  assert.equal(isPendingRow({ status: 'done', decision: 'needs_parser', recommend: 'ingest' }), true);
  assert.equal(isPendingRow({ status: 'done', decision: 'dismissed', recommend: 'review' }), false);
  assert.equal(isPendingRow({ status: 'done', decision: null, recommend: 'ignore' }), false);
  assert.equal(isPendingRow({ status: 'pending', decision: null, recommend: 'review' }), false);
  assert.equal(isPendingRow({ status: 'done', decision: 'kept', recommend: 'ingest' }), false);
});

// The row the importer gave a real "Undeliverable" mail: matched to a store, kind 'other', an order number and nothing else.
function parsedRow(over: Partial<ParsedEmailOrder> = {}): ParsedEmailOrder {
  return {
    uid: 'm:x', messageId: '<x@test>', subject: 'Undeliverable: Widget', from: 'shipment@amazon.example.test', date: '2026-11-15T19:00:00Z',
    platform: 'Amazon', kind: 'other', forwarded: false, orderNumber: '111-2223334-4445556', itemDescription: '',
    cost: 0, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: ['shipment@amazon.example.test'], rawSnippet: '',
    ...over,
  };
}

test('dataUnused: a kind-other row with no payload is unused, whatever else it names', () => {
  assert.equal(dataUnused(parsedRow()), true);
  assert.equal(dataUnused(parsedRow({ trackingNumbers: ['1Z999AA10123456784'], expected: { start: '2026-11-20', end: '2026-11-22' } })), true);
});

test('dataUnused: each payload a consumer reads makes the row used, and so does noise', () => {
  const payloads: Partial<ParsedEmailOrder>[] = [
    { noise: { reason: 'sign-in', purge: false } as never },
    { bgReceipt: { receiptId: 'R-TEST1', trackingNumbers: [] } },
    { bgExpiry: {} as never },
    { bgPriceChange: {} as never },
    { bgUploadDeadline: { commitmentId: null } },
    { remittance: {} as never },
    { returnLabel: {} as never },
    { amazonReturn: {} as never },
    { amazonReturnEvent: {} as never },
  ];
  for (const p of payloads) assert.equal(dataUnused(parsedRow(p)), false, Object.keys(p)[0]);
  // The eGift link is non-enumerable on a real row; it is read by name.
  const egift = parsedRow();
  Object.defineProperty(egift, 'egiftDelivery', { value: {}, enumerable: false });
  assert.equal(dataUnused(egift), false);
});

test('dataUnused: only kinds other and refund can be unused', () => {
  for (const kind of ['ordered', 'shipped', 'delivered', 'cancelled', 'delayed', 'payment'] as const) assert.equal(dataUnused(parsedRow({ kind })), false, kind);
});

test('dataUnused: a refund the import only holds for a person is unused, one with a payload is not', () => {
  const refund = parsedRow({ kind: 'refund', platform: 'Walmart', subject: 'Your refund has been issued', from: 'help@walmart.example.test' });
  assert.equal(dataUnused(refund), true);
  assert.equal(dataUnused({ ...refund, amazonReturnEvent: {} as never }), false);
  assert.equal(dataUnused({ ...refund, returnLabel: {} as never }), false);
  const cache = new Map<string, ParsedEmailOrder | null>([['refund', refund], ['order', parsedRow({ kind: 'ordered' })]]);
  assert.deepEqual(triageCandidates(cache), ['refund']);
  assert.deepEqual(recognizedIds(cache), ['order']);
});

test('triage candidates: unrecognized mail and unused rows, once each; recognized ids leave the unused rows out', () => {
  const cache = new Map<string, ParsedEmailOrder | null>([
    ['unknown', null],
    ['unused', parsedRow()],
    ['order', parsedRow({ kind: 'ordered' })],
    ['noise', parsedRow({ noise: { reason: 'sign-in', purge: false } as never })],
  ]);
  assert.deepEqual(triageCandidates(cache), ['unknown', 'unused']);
  assert.deepEqual(recognizedIds(cache), ['order', 'noise']);
  // A message already judged is skipped by the run's own InboxTriage lookup, so a second run finds nothing new.
  const seen = new Set(['unknown', 'unused']);
  assert.deepEqual(triageCandidates(cache).filter(id => !seen.has(id)), []);
});

test('the prompt names the matched store for an unused row, and carries no order number', () => {
  const m = { fromDomain: 'amazon.example.test', subject: 'Undeliverable: Widget', text: 'Order 111-2223334-4445556 could not be delivered.' };
  const plain = redactForTriage(m);
  assert.ok(!plain.includes('Note:'));
  const out = redactForTriage({ ...m, matchedPlatform: 'Amazon' });
  assert.ok(out.includes('\nNote: The app matched this to Amazon order mail but reads nothing from it.\nSubject:'));
  assert.ok(!out.includes('4445556'));
  // Only a plain platform name goes in the note.
  assert.ok(!redactForTriage({ ...m, matchedPlatform: 'Sam <sam@home.example.test>' }).includes('Note:'));
  assert.ok(!redactForTriage({ ...m, matchedPlatform: 'Unknown' }).includes('Note:'));
});

test('the prompt says a refund is money to keep, with the store when its name is plain', () => {
  const m = { fromDomain: 'walmart.example.test', subject: 'Your refund has been issued', text: 'We refunded $24.99 for order 2000123-45678901.' };
  const out = redactForTriage({ ...m, matchedPlatform: 'Walmart', matchedKind: 'refund' });
  assert.ok(out.includes('\nNote: The app read this as Walmart refund mail but nothing records it.'));
  assert.ok(out.includes('never "ignore"'));
  assert.ok(!out.includes('order mail but reads nothing'));
  assert.ok(!out.includes('45678901'));
  const noStore = redactForTriage({ ...m, matchedPlatform: 'Sam <sam@home.example.test>', matchedKind: 'refund' });
  assert.ok(noStore.includes('Note: The app read this as refund mail'));
  assert.ok(!noStore.includes('sam@'));
  // Another kind keeps the order-mail note.
  assert.ok(redactForTriage({ ...m, matchedPlatform: 'Walmart', matchedKind: 'other' }).includes('Walmart order mail but reads nothing'));
});

test('guardRefund: an ignore answer for a refund becomes review with no rule; everything else is unchanged', () => {
  const ignore = { category: 'marketing' as const, recommend: 'ignore' as const, reason: 'Looks like a notice', ignoreRule: { fromDomain: 'walmart.example.test', subjectContains: 'refund' }, ingestKind: null, fields: {} };
  const g = guardRefund(ignore, 'refund');
  assert.equal(g.recommend, 'review');
  assert.equal(g.ignoreRule, null);
  assert.equal(g.reason, 'Refund mail kept for review. Looks like a notice');
  assert.ok(guardRefund({ ...ignore, reason: 'x'.repeat(200) }, 'refund').reason.length <= 200);
  assert.equal(guardRefund(ignore, 'other'), ignore);
  assert.equal(guardRefund(ignore, undefined), ignore);
  assert.equal(guardRefund(ignore, null), ignore);
  const ingest = { ...ignore, recommend: 'ingest' as const, ignoreRule: null, ingestKind: 'refund' };
  assert.equal(guardRefund(ingest, 'refund'), ingest);
  // A guarded row is a pending review row, and the auto plan leaves it for a person.
  assert.equal(planAutoTriage([{ id: 1, status: 'done', decision: null, ...g }] as never, []).decisions.length, 0);
});

test('heldCancel: a cancel email the import did not apply goes to triage, and its sender stays recognized', () => {
  const held = parsedRow({ kind: 'cancelled', subject: 'Cancellation update', cancel: { amount: 0, whole: true, confirmed: false } });
  const applied = parsedRow({ kind: 'cancelled', subject: 'Your order has been cancelled', cancel: { amount: 0, whole: true } });
  assert.equal(heldCancel(held), true);
  assert.equal(heldCancel(applied), false);
  assert.equal(heldCancel(parsedRow({ kind: 'cancelled' })), false);
  assert.equal(heldCancel(parsedRow({ kind: 'action-needed', cancel: { amount: 0, whole: true, confirmed: false } } as never)), false);
  assert.equal(dataUnused(held), false);
  const cache = new Map<string, ParsedEmailOrder | null>([['held', held], ['applied', applied], ['unused', parsedRow()]]);
  assert.deepEqual(triageCandidates(cache), ['held', 'unused']);
  assert.deepEqual(recognizedIds(cache), ['held', 'applied']);
  assert.deepEqual(triageMatched(held), { platform: 'Amazon', kind: 'cancelled' });
  assert.deepEqual(triageMatched(parsedRow()), { platform: 'Amazon', kind: 'other' });
  assert.equal(triageMatched(applied), undefined);
  assert.equal(triageMatched(null), undefined);
});

test('the prompt says a held cancel was not applied and asks for ingest or review, never ignore', () => {
  const m = { fromDomain: 'amazon.example.test', subject: 'Cancellation update', text: 'Order 111-2223334-4445556: your order has been cancelled.' };
  const out = redactForTriage({ ...m, matchedPlatform: 'Amazon', matchedKind: 'cancelled' });
  assert.ok(out.includes('\nNote: The app read this as Amazon cancel mail but did not cancel the order'));
  assert.ok(out.includes('ingest_kind "cancel"'));
  assert.ok(out.includes('never "ignore"'));
  assert.ok(!/a person|someone|review it yourself/i.test(out.slice(0, out.indexOf('Subject:'))));
  assert.ok(!out.includes('4445556'));
  assert.ok(!redactForTriage({ ...m, matchedPlatform: 'Sam <sam@home.example.test>', matchedKind: 'cancelled' }).includes('sam@'));
});

test('guardRefund: an ignore answer for a held cancel becomes review with no rule', () => {
  const ignore = { category: 'marketing' as const, recommend: 'ignore' as const, reason: 'Looks like a notice', ignoreRule: { fromDomain: 'amazon.example.test', subjectContains: 'cancel' }, ingestKind: null, fields: {} };
  const g = guardRefund(ignore, 'cancelled');
  assert.equal(g.recommend, 'review');
  assert.equal(g.ignoreRule, null);
  assert.equal(g.reason, 'Cancel mail kept for review. Looks like a notice');
  const ingest = { ...ignore, recommend: 'ingest' as const, ignoreRule: null, ingestKind: 'cancel' };
  assert.equal(guardRefund(ingest, 'cancelled'), ingest);
});

test('triageGroup: the platform, else the buying group, else other; always a plain lowercase name', () => {
  assert.equal(triageGroup('Amazon', null), 'amazon');
  assert.equal(triageGroup('Costco', 'bfmr'), 'costco');
  assert.equal(triageGroup('Unknown', 'bfmr'), 'bfmr');
  assert.equal(triageGroup(null, 'bigskybuyers'), 'bigskybuyers');
  assert.equal(triageGroup(null, null), 'other');
  assert.equal(triageGroup('Some Store!', 'bfmr'), 'other');
});

test('safeIngestKind keeps one short lowercase word only', () => {
  assert.equal(safeIngestKind('Receipt'), 'receipt');
  assert.equal(safeIngestKind('lease bill'), undefined);
  assert.equal(safeIngestKind('order 12345'), undefined);
  assert.equal(safeIngestKind(null), undefined);
});

test('review mail is reported only when done, undecided, unreported and a day old', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const row = { status: 'done', recommend: 'review', decision: null as string | null, escalatedAt: null as Date | null, triagedAt: new Date('2026-12-01T11:59:00Z') };
  assert.equal(isReviewReportable(row, now), true);
  assert.equal(isReviewReportable({ ...row, triagedAt: new Date(now.getTime() - REVIEW_REPORT_WAIT_MS) }, now), true);
  assert.equal(isReviewReportable({ ...row, triagedAt: new Date('2026-12-01T12:01:00Z') }, now), false);
  assert.equal(isReviewReportable({ ...row, status: 'failed' }, now), false);
  assert.equal(isReviewReportable({ ...row, recommend: 'ignore' }, now), false);
  assert.equal(isReviewReportable({ ...row, decision: 'dismissed' }, now), false);
  assert.equal(isReviewReportable({ ...row, escalatedAt: now }, now), false);
  assert.equal(reviewReportCutoff(now).toISOString(), '2026-12-01T12:00:00.000Z');
});

test('the report signal separates needs_parser from undecided review mail', () => {
  assert.equal(reportSignalFor({ decision: 'needs_parser', recommend: 'review' }), 'triage-needs-parser');
  assert.equal(reportSignalFor({ decision: null, recommend: 'review' }), 'triage-review');
  assert.equal(reportSignalFor({ decision: null, recommend: 'ingest' }), null);
  assert.equal(reportSignalFor({ decision: 'dismissed', recommend: 'review' }), null);
});

test('handledByGiftIngest: Amazon eGift mail is the gift ingest\'s, other mail is not', () => {
  assert.equal(handledByGiftIngest('gc@gift-cards.amazon.com', 'Pat Sent You a Gift Card for Shop'), true);
  assert.equal(handledByGiftIngest('auto@amazon.com', 'Your Gift Cards were sent!'), true);
  assert.equal(handledByGiftIngest('auto@amazon.com', 'Your order has been canceled'), false);
  assert.equal(handledByGiftIngest('x@evil-amazon.com', 'Your Gift Card was sent'), false);
});
