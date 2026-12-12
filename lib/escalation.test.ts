import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shapeOfLine, shapeOfText, fingerprint, UnparsedTally, postEscalation, reportUnparsed, reportTriageNeedsParser, TRIAGE_SIGNAL, TRIAGE_REVIEW_SIGNAL, FIXTURE_LEGEND, type EscalationReport, type TriageMail } from './escalation.ts';
import { classifyNonOrder, parseBgUploadDeadline } from './emailNoise.ts';
import { parseRawOrderEmail, groupOf, type UnparsedGroupMail } from './emailMessage.ts';

// Synthetic people, addresses, ids and amounts throughout.

const SUBJECT = 'Action Required: Tracking needed for commitment CM-1000000001';
const BODY = [
  'Hi Sam Example,',
  '',
  'Action is required on your commitment CM-1000000001 for the Widget Pro 256GB.',
  'Please upload tracking by Nov. 30, 2026 or the commitment of $1,299.00 will be cancelled.',
  'Ship to 123 Main St, Portland, OR 97201. Questions: help@buyinggroup.com',
  'https://buyinggroup.com/commitments/1000000001?token=abcDEF123',
].join('\n');

test('a shape keeps known notice words and replaces everything else with its kind', () => {
  assert.equal(shapeOfLine(SUBJECT), 'action required tracking needed for commitment <n>');
  assert.equal(shapeOfLine('Hi Sam Example,'), 'hi <w>+');
  assert.equal(shapeOfLine('Total $1,299.00 due 11/30/2026 at https://example.test/pay?x=1 or pay@example.test'), 'total <money> due <date> at <url> or <email>');
  assert.equal(shapeOfLine('   '), '');
});

test('nothing from the mail survives in a shape except vocabulary words', () => {
  const shape = shapeOfText(BODY);
  for (const leak of ['Sam', 'Example', 'CM-1000000001', '1000000001', 'Widget', '256', '1,299', 'Main', 'Portland', '97201', 'help@', 'buyinggroup.com', 'abcDEF123', 'Nov']) {
    assert.ok(!shape.includes(leak), `shape leaked ${leak}`);
  }
  assert.ok(!/\d/.test(shape), 'a shape holds no digits');
  assert.ok(!/[@$]/.test(shape));
  assert.match(shape, /^hi <w>\+\naction is required on your commitment <n> for the <w>\+ <n>/);
  assert.match(shape, /please upload tracking by/);
});

test('a shape is capped in lines and tokens', () => {
  const many = Array.from({ length: 100 }, () => 'order shipped').join('\n');
  assert.equal(shapeOfText(many).split('\n').length, 40);
  assert.equal(shapeOfLine(Array.from({ length: 60 }, (_, i) => (i % 2 ? 'order' : 'x1')).join(' ')).split(' ').length, 24);
});

test('the fingerprint is stable, hex, and differs per part', () => {
  const a = fingerprint(['unparsed-group-mail', 'bfmr', 'action required']);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(a, fingerprint(['unparsed-group-mail', 'bfmr', 'action required']));
  assert.notEqual(a, fingerprint(['unparsed-group-mail', 'bfmr', 'action needed']));
  assert.notEqual(fingerprint(['ab', 'c']), fingerprint(['a', 'bc']));
});

test('the tally counts each message once and groups by sender group and subject shape', () => {
  const t = new UnparsedTally();
  t.add({ id: 'm1', group: 'buyinggroup', subject: SUBJECT, body: BODY, day: '2026-11-28' });
  t.add({ id: 'm1', group: 'buyinggroup', subject: SUBJECT, body: BODY, day: '2026-11-28' });
  // A different commitment id and person: the same kind of mail.
  t.add({ id: 'm2', group: 'buyinggroup', subject: 'Action Required: Tracking needed for commitment CM-2000000002', body: 'Hi Pat,\nAction is required.', day: '2026-11-30' });
  t.add({ id: 'm3', group: 'bfmr', subject: 'New deals this week', body: 'Deals', day: '2026-11-29' });
  assert.equal(t.size, 2);
  const due = t.due('owner/repo', 'order-email');
  assert.equal(due.length, 2);
  const r = due[0];
  assert.equal(r.repo, 'owner/repo');
  assert.equal(r.component, 'order-email');
  assert.equal(r.error_class, 'parse');
  assert.equal(r.signal, 'unparsed-group-mail');
  assert.equal(r.count, 2);
  assert.equal(r.first_day, '2026-11-28');
  assert.equal(r.last_day, '2026-11-30');
  assert.deepEqual(r.fields, { sender_group: 'buyinggroup', subject_shape: 'action required tracking needed for commitment <n>', asks_for_action: 'yes' });
  assert.match(r.fixture!.name, /^unparsed-buyinggroup-[0-9a-f]{8}\.txt$/);
  // The first line says how to read the sample; the mail's shape follows.
  assert.match(r.fixture!.text, /^Format: lower-cased, punctuation removed[^\n]*\nSender group: buyinggroup\nSubject: action required tracking needed for commitment <n>\n\nhi <w>\+\n/);
  assert.equal(due[1].fields.asks_for_action, 'no');
  // The whole report is free of the mail's own data.
  const json = JSON.stringify(due);
  for (const leak of ['Sam', 'Pat', 'CM-', '1000000001', 'Widget', '1,299', 'Portland', 'm1', 'm2']) assert.ok(!json.includes(leak), `report leaked ${leak}`);
});

test('a report is due again only when its count has grown', () => {
  const t = new UnparsedTally();
  t.add({ id: 'm1', group: 'bfmr', subject: SUBJECT, body: BODY, day: '2026-11-28' });
  const [first] = t.due('owner/repo', 'order-email');
  t.sent(first);
  assert.deepEqual(t.due('owner/repo', 'order-email'), []);
  t.add({ id: 'm1', group: 'bfmr', subject: SUBJECT, body: BODY, day: '2026-11-28' });
  assert.deepEqual(t.due('owner/repo', 'order-email'), []);
  t.add({ id: 'm2', group: 'bfmr', subject: SUBJECT, body: BODY, day: '2026-11-29' });
  assert.equal(t.due('owner/repo', 'order-email')[0].count, 2);
});

test('the tally stops taking new kinds at its cap, and a group name that is not a plain word is not passed on', () => {
  const t = new UnparsedTally(2);
  t.add({ id: 'a', group: 'bfmr', subject: 'order shipped', body: '', day: '2026-11-28' });
  t.add({ id: 'b', group: 'bfmr', subject: 'order cancelled', body: '', day: '2026-11-28' });
  t.add({ id: 'c', group: 'bfmr', subject: 'order returned', body: '', day: '2026-11-28' });
  assert.equal(t.size, 2);
  const u = new UnparsedTally();
  u.add({ id: 'a', group: 'Sam <sam@home.example.test>', subject: 'x', body: '', day: '2026-11-28' });
  assert.equal(u.due('owner/repo', 'c')[0].fields.sender_group, 'other');
});

const REPORT: EscalationReport = {
  repo: 'owner/repo', component: 'order-email', error_class: 'parse', signal: 'unparsed-group-mail', fingerprint: 'a'.repeat(16),
  count: 3, first_day: '2026-11-28', last_day: '2026-11-30', fields: { sender_group: 'bfmr' },
};
const ENV = { url: 'http://queue.example.test:8080/', token: 't'.repeat(32), repo: 'owner/repo' };

test('postEscalation is skipped unless the url, token and repo are all set', async () => {
  let calls = 0;
  const f = (async () => { calls++; return new Response('{}'); }) as typeof fetch;
  assert.deepEqual(await postEscalation(REPORT, {}, f), { result: 'skipped' });
  assert.deepEqual(await postEscalation(REPORT, { url: ENV.url, token: ENV.token }, f), { result: 'skipped' });
  assert.deepEqual(await postEscalation(REPORT, { url: ENV.url, repo: ENV.repo }, f), { result: 'skipped' });
  assert.equal(calls, 0);
});

test('postEscalation posts the report with the bearer token and tells a refusal from an outage', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const reply = (status: number) => (async (url: string | URL | Request, init?: RequestInit) => { seen.push({ url: String(url), init: init! }); return new Response('{}', { status }); }) as typeof fetch;
  assert.deepEqual(await postEscalation(REPORT, ENV, reply(202)), { result: 'ok', status: 202 });
  assert.equal(seen[0].url, 'http://queue.example.test:8080/api/escalations');
  assert.equal((seen[0].init.headers as Record<string, string>).Authorization, `Bearer ${ENV.token}`);
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), REPORT);
  assert.deepEqual(await postEscalation(REPORT, ENV, reply(422)), { result: 'rejected', status: 422 });
  assert.deepEqual(await postEscalation(REPORT, ENV, reply(503)), { result: 'error', status: 503 });
  const down = (async () => { throw new Error('connect refused'); }) as typeof fetch;
  assert.deepEqual(await postEscalation(REPORT, ENV, down), { result: 'error' });
});

test('reportUnparsed sends what is due once, logs counts only, and retries after an outage', async () => {
  const t = new UnparsedTally();
  t.add({ id: 'm1', group: 'buyinggroup', subject: SUBJECT, body: BODY, day: '2026-11-28' });
  assert.deepEqual(await reportUnparsed(t, 'order-email', {}), []);
  let status = 503;
  let calls = 0;
  const f = (async () => { calls++; return new Response('{}', { status }); }) as typeof fetch;
  assert.deepEqual(await reportUnparsed(t, 'order-email', ENV, f), ['[escalation] component=order-email signal=unparsed-group-mail group=buyinggroup count=1 result=error status=503']);
  status = 202;
  assert.deepEqual(await reportUnparsed(t, 'order-email', ENV, f), ['[escalation] component=order-email signal=unparsed-group-mail group=buyinggroup count=1 result=ok status=202']);
  assert.deepEqual(await reportUnparsed(t, 'order-email', ENV, f), []);
  assert.equal(calls, 2);
  // A refusal is not sent again either.
  status = 422;
  t.add({ id: 'm2', group: 'buyinggroup', subject: SUBJECT, body: BODY, day: '2026-11-29' });
  assert.equal((await reportUnparsed(t, 'order-email', ENV, f)).length, 1);
  assert.deepEqual(await reportUnparsed(t, 'order-email', ENV, f), []);
});

test('groupOf names the buying group of a sender, subdomains included', () => {
  assert.equal(groupOf(['team@bigskybuyers.com']), 'bigskybuyers');
  assert.equal(groupOf(['x@store.example.test', 'no-reply@mail.bfmr.com']), 'bfmr');
  assert.equal(groupOf(['x@notbfmr.com.example.test']), null);
  assert.equal(groupOf([]), null);
});

function groupMail(subject: string, body: string): string {
  return [
    'From: BuyingGroup <support@buyinggroup.com>',
    'To: sam@orders.example.test',
    `Subject: ${subject}`,
    'Date: Mon, 30 Nov 2026 03:05:10 +0000',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '',
  ].join('\r\n');
}

// A notice nobody will write a parser for, so these two tests outlive the parsers that later fixes add.
const UNKNOWN_SUBJECT = 'Warehouse closed on Friday';
const UNKNOWN_BODY = 'Hi Sam,\n\nOur warehouse is closed this Friday. Deliveries resume Monday.\n';

test('buying-group mail no parser reads is handed to onUnparsed and still not imported', async () => {
  const seen: UnparsedGroupMail[] = [];
  const opts = { shared: true, bgReceipts: true, noise: true, onUnparsed: (m: UnparsedGroupMail) => { seen.push(m); } };
  assert.equal(await parseRawOrderEmail(groupMail(UNKNOWN_SUBJECT, UNKNOWN_BODY), 'k-action', opts), null);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].group, 'buyinggroup');
  assert.equal(seen[0].subject, UNKNOWN_SUBJECT);
  assert.match(seen[0].body, /warehouse is closed/);
  assert.equal(seen[0].date?.toISOString(), '2026-11-30T03:05:10.000Z');
  // A sign-in code is account mail: read elsewhere, never reported.
  assert.equal(await parseRawOrderEmail(groupMail('Your sign-in code', 'Your verification code is 123456'), 'k-code', opts), null);
  assert.equal(seen.length, 1);
});

test('mail a group parser does read, and callers that did not ask for group notices, never reach onUnparsed', async () => {
  const seen: UnparsedGroupMail[] = [];
  const onUnparsed = (m: UnparsedGroupMail) => { seen.push(m); };
  const priceChange = groupMail('Commitment Price Change Scheduled',
    '<html><body><p>Price change scheduled on: CM-1000000001,<br>New price will be: 599.00<br>New comission will be: 2.00<br>On Nov. 23, 2026, 4 a.m..</p></body></html>');
  const r = await parseRawOrderEmail(priceChange, 'k-price', { shared: true, bgReceipts: true, onUnparsed });
  assert.ok(r?.bgPriceChange);
  assert.equal(await parseRawOrderEmail(groupMail(UNKNOWN_SUBJECT, UNKNOWN_BODY), 'k-action2', { shared: true, onUnparsed }), null);
  assert.equal(seen.length, 0);
});

const SHAPE = 'action required tracking needed for commitment <n>';
const triageMail = (rowId: number, messageId: string, over: Partial<TriageMail> = {}): TriageMail => (
  { rowId, messageId, group: 'amazon', subject: SUBJECT, body: BODY, day: '2026-11-28', kind: 'receipt', ...over });

test('a needs_parser report has the triage signal and group, and only shapes', async () => {
  const bodies: string[] = [];
  const f = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(String(init!.body)); return new Response('{}', { status: 202 }); }) as typeof fetch;
  // The same kind of mail twice (other commitment id): one report counting both messages.
  const second = triageMail(2, 'm2', { subject: 'Action Required: Tracking needed for commitment CM-2000000002' });
  const { lines, doneRowIds } = await reportTriageNeedsParser([triageMail(1, 'm1'), second], 'order-email', ENV, f);
  assert.deepEqual(doneRowIds, [1, 2]);
  assert.deepEqual(lines, ['[escalation] component=order-email signal=triage-needs-parser group=amazon count=2 result=ok status=202']);
  assert.equal(bodies.length, 1);
  const r = JSON.parse(bodies[0]) as EscalationReport;
  assert.equal(r.signal, TRIAGE_SIGNAL);
  assert.equal(r.component, 'order-email');
  assert.equal(r.error_class, 'parse');
  assert.equal(r.count, 2);
  assert.equal(r.fingerprint, fingerprint([TRIAGE_SIGNAL, 'amazon', SHAPE]));
  assert.deepEqual(r.fields, { sender_group: 'amazon', subject_shape: SHAPE, asks_for_action: 'yes', ingest_kind: 'receipt' });
  assert.match(r.fixture!.name, /^triage-amazon-[0-9a-f]{8}\.txt$/);
  assert.ok(r.fixture!.text.startsWith(`${FIXTURE_LEGEND}\nSender group: amazon\n`));
  // No digit and no address in anything that describes the mail.
  const shown = JSON.stringify([r.fields, r.fixture!.text]);
  assert.ok(!/\d/.test(shown), 'no digits');
  assert.ok(!/[@$]/.test(shown), 'no addresses or amounts');
  for (const leak of ['Sam', 'CM-', 'Widget', 'Portland', 'abcDEF123', 'm1', 'm2']) assert.ok(!bodies[0].includes(leak), `report leaked ${leak}`);
});

test('a needs_parser report from a stored subject alone has an empty body shape and no ingest_kind when the answer is not a word', async () => {
  let body = '';
  const f = (async (_url: string | URL | Request, init?: RequestInit) => { body = String(init!.body); return new Response('{}', { status: 202 }); }) as typeof fetch;
  await reportTriageNeedsParser([triageMail(1, 'm1', { body: '', kind: undefined, group: 'Not a plain name!' })], 'order-email', ENV, f);
  const r = JSON.parse(body) as EscalationReport;
  assert.equal(r.fields.sender_group, 'other');
  assert.ok(!('ingest_kind' in r.fields));
  assert.ok(r.fixture!.text.endsWith(`Subject: ${SHAPE}\n\n\n`));
});

test('only rows whose report the queue took or refused are done; an outage leaves them for the next run', async () => {
  const items = [triageMail(1, 'm1'), triageMail(2, 'm2', { subject: 'Payout notice' }), triageMail(3, 'm3')];
  const reply = (...statuses: number[]) => {
    let n = 0;
    return (async () => new Response('{}', { status: statuses[Math.min(n++, statuses.length - 1)] })) as typeof fetch;
  };
  // First report accepted, second hits an outage: rows 1 and 3 share the first report.
  assert.deepEqual((await reportTriageNeedsParser(items, 'order-email', ENV, reply(202, 503))).doneRowIds, [1, 3]);
  // A refusal counts as reported, so it is not sent again.
  assert.deepEqual((await reportTriageNeedsParser(items, 'order-email', ENV, reply(422))).doneRowIds, [1, 2, 3]);
  assert.deepEqual((await reportTriageNeedsParser(items, 'order-email', ENV, reply(503))).doneRowIds, []);
  // No answer at all.
  assert.deepEqual((await reportTriageNeedsParser(items, 'order-email', ENV, (async () => { throw new Error('down'); }) as typeof fetch)).doneRowIds, []);
});

test('with the escalation env unset nothing is sent and no row is done', async () => {
  let calls = 0;
  const f = (async () => { calls++; return new Response('{}'); }) as typeof fetch;
  assert.deepEqual(await reportTriageNeedsParser([triageMail(1, 'm1')], 'order-email', {}, f), { lines: [], doneRowIds: [] });
  assert.equal(calls, 0);
});

test('an undecided review report uses its own signal, a different fingerprint, and shapes only', async () => {
  const bodies: string[] = [];
  const f = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(String(init!.body)); return new Response('{}', { status: 202 }); }) as typeof fetch;
  const { doneRowIds, lines } = await reportTriageNeedsParser([triageMail(7, 'm7')], 'order-email', ENV, f, TRIAGE_REVIEW_SIGNAL);
  assert.deepEqual(doneRowIds, [7]);
  assert.deepEqual(lines, ['[escalation] component=order-email signal=triage-review group=amazon count=1 result=ok status=202']);
  const r = JSON.parse(bodies[0]) as EscalationReport;
  assert.equal(r.signal, 'triage-review');
  assert.equal(r.error_class, 'parse');
  assert.equal(r.fingerprint, fingerprint([TRIAGE_REVIEW_SIGNAL, 'amazon', SHAPE]));
  assert.notEqual(r.fingerprint, fingerprint([TRIAGE_SIGNAL, 'amazon', SHAPE]));
  for (const leak of ['Sam', 'CM-', 'Widget', 'Portland', 'abcDEF123', 'm7']) assert.ok(!bodies[0].includes(leak), `report leaked ${leak}`);
});

test('an unconfirmed-cancel report has its own signal and fixture name, and carries shapes only', async () => {
  const { UNCONFIRMED_CANCEL_SIGNAL } = await import('./escalation.ts');
  const t = new UnparsedTally(50, UNCONFIRMED_CANCEL_SIGNAL);
  t.add({ id: 'm1', group: 'amazon', subject: 'Need to cancel your Acme Desk Lamp order 111-2223334-4445556?', body: 'Use this link to cancel your order. Total $40.00 for Acme Desk Lamp', day: '2026-12-04' });
  t.add({ id: 'm2', group: 'amazon', subject: 'Need to cancel your Acme Desk Lamp order 111-2223334-4445556?', body: 'Use this link to cancel your order.', day: '2026-12-04' });
  const [r] = t.due('owner/repo', 'order-email');
  assert.equal(r.signal, 'unconfirmed-cancel');
  assert.equal(r.component, 'order-email');
  assert.equal(r.error_class, 'parse');
  assert.equal(r.count, 2);
  assert.match(r.fixture!.name, /^unconfirmed-cancel-amazon-[0-9a-f]{8}\.txt$/);
  const text = JSON.stringify(r);
  for (const leak of ['Acme', 'Lamp', '111-', '4445556', '40.00']) assert.ok(!text.includes(leak), `report leaked ${leak}`);
});

test('a BuyingGroup tracking-upload-deadline notice is recognized, with or without a commitment id', async () => {
  const [head, , ...rest] = readFileSync(new URL('./fixtures/escalations/1f9c6869a05e-unparsed-buyinggroup-1f9c6869.txt', import.meta.url), 'utf8').split('\n').slice(2);
  const subject = head.replace(/^Subject:\s*/, '').replace('<w>', 'Friday');
  const opts = { shared: true, bgReceipts: true };
  const r = await parseRawOrderEmail(groupMail(subject, rest.join('\n')), 'k-deadline', opts);
  assert.equal(r?.platform, 'BuyingGroup');
  assert.deepEqual(r?.bgUploadDeadline, { commitmentId: null });
  const withId = await parseRawOrderEmail(groupMail(subject, 'Commitment: CM-1000000001\nUpload tracking soon.'), 'k-deadline2', opts);
  assert.deepEqual(withId?.bgUploadDeadline, { commitmentId: 'CM-1000000001' });
  // Unrelated BuyingGroup mail is still unparsed.
  assert.equal(await parseRawOrderEmail(groupMail(UNKNOWN_SUBJECT, UNKNOWN_BODY), 'k-other', opts), null);
});

const fixtureOf = (name: string) => readFileSync(new URL(`./fixtures/escalations/${name}.txt`, import.meta.url), 'utf8').split('\n').slice(2);
const subjectOf = (name: string) => fixtureOf(name)[0].replace(/^Subject:\s*/, '').replace('<w>+', 'Alpha beta').replace(/<w>/g, 'Alpha').replace('<n>', '1234');

test('BuyingGroup notices that need a person are recognized as held alerts', async () => {
  const opts = { shared: true, bgReceipts: true };
  for (const name of ['173009ad2b84-unparsed-buyinggroup-173009ad', 'f35acd646e4c-unparsed-buyinggroup-f35acd64', 'ff4f7cb2b49a-unparsed-buyinggroup-ff4f7cb2', '48c24a8c5665-unparsed-buyinggroup-48c24a8c', 'd47b699d63a8-unparsed-buyinggroup-d47b699d']) {
    const r = await parseRawOrderEmail(groupMail(subjectOf(name), 'Commitment: CM-1000000001\nPlease review.'), `k-${name}`, opts);
    assert.deepEqual(r?.bgUploadDeadline, { commitmentId: 'CM-1000000001' }, name);
  }
  assert.equal(await parseRawOrderEmail(groupMail(UNKNOWN_SUBJECT, UNKNOWN_BODY), 'k-other2', opts), null);
});

test('BuyingGroup newsletter and deal-digest samples are noise; money mail from the same sender is not', () => {
  for (const name of ['105cefb1a4dc-unparsed-buyinggroup-105cefb1', '830c9abfb445-unparsed-buyinggroup-830c9abf', 'eddce3a24f04-unparsed-buyinggroup-eddce3a2', 'bbc1059cc9ec-unparsed-buyinggroup-bbc1059c']) {
    assert.equal(classifyNonOrder(['x@buyinggroup.com'], subjectOf(name))?.reason, 'promo', name);
  }
  for (const s of ['New commitment price change for your deal', 'New payout for your deal', 'New claim update on your deal', 'Thank you, your payout was sent', 'Thank you for your payment', 'Payment received: thank you', 'Thank you - your receipt', 'Commitment price change scheduled', 'Your Commitment Has Been Affected - Deal Expired']) {
    assert.equal(classifyNonOrder(['x@buyinggroup.com'], s), null, s);
  }
});

test('BuyingGroup payment/payout request subjects are not held notices, and a bare thank-you is not noise', () => {
  assert.equal(parseBgUploadDeadline('Payment request approved', ''), null);
  assert.equal(parseBgUploadDeadline('Payout request rejected', ''), null);
  assert.deepEqual(parseBgUploadDeadline('Return Request Approved', ''), { commitmentId: null });
  assert.equal(classifyNonOrder(['x@buyinggroup.com'], 'Thank you for submitting your tracking'), null);
});
