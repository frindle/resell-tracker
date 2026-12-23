import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  AMAZON_MONEY_SIGNAL, FailureTally, classifyAmazonMoneyMismatch, classifyApiError, classifyCarrierPage, classifyCommandFailure, classifyThrown, fixtureFor, isHumanClass,
  renderDiag, reportFailures, shapeFailureLine, shapeHost, shapePath,
} from './escalationFailures.ts';
import { COMPONENTS, EXTENSION_REPO, TRACKER_REPO, pointerFor, repoFor } from './escalationPointers.ts';

// Synthetic names, ids and amounts throughout.

test('every tracker file a pointer names exists in this repo', () => {
  for (const [name, c] of Object.entries(COMPONENTS)) {
    assert.ok(c.expected.length > 20, name);
    if (c.repo !== TRACKER_REPO) { assert.equal(c.repo, EXTENSION_REPO); continue; }
    for (const f of [...c.files, ...(c.test ? [c.test] : [])]) assert.ok(existsSync(f), `${name}: ${f} is missing`);
  }
});

test('a pointer adds a plan step and a route file only when they have the expected shape', () => {
  assert.deepEqual(pointerFor('plan-egift', { step: 'openDelivery' })?.step, 'openDelivery');
  assert.equal(pointerFor('plan-egift', { step: '../../etc' })?.step, undefined);
  assert.equal(pointerFor('api-route', { routeFile: 'app/api/orders/[id]/route.ts' })?.files[0], 'app/api/orders/[id]/route.ts');
  assert.deepEqual(pointerFor('api-route', { routeFile: '../secret.ts' })?.files, []);
  assert.equal(pointerFor('nope'), undefined);
  assert.equal(repoFor('ext-track-carrier'), EXTENSION_REPO);
});

test('shapes keep plain words, zero digits and hide names', () => {
  assert.equal(shapeFailureLine('Label image not found for Sam Example order 112-3456789-0123456'), 'label image not found for <w>+ order <n>');
  assert.equal(shapeHost('www.fedex.com'), 'www.fedex.com');
  assert.equal(shapeHost('m.media-amazon.com'), 'm.media-amazon.com');
  assert.equal(shapeHost('cdn.sam-example.test'), '<host>');
  assert.equal(shapePath('/gp/css/order-details/112-3456789-0123456?ref=x#y'), '/gp/css/order-details/<id>');
  assert.equal(shapePath('/images/I/81abCDef12.png'), '/images/<id>/<id>');
});

test('a page diagnostic is shaped again here, whatever the sender wrote', () => {
  const text = renderDiag({
    path: '/progress-tracker/package/1Z999AA10123456784',
    title: 'Track order 112-3456789-0123456 for Sam Example',
    headings: ['Arriving Thursday', 'Hello Sam'], buttons: ['Return items', 'Print label'], links: ['Sam Example help'], labels: ['Email sam@example.test'],
    images: [{ alt: 'Sam Example QR 12345', host: 'cdn.sam-example.test', path: '/qr/AbC123.png' }, { alt: 'label', host: 'images-na.ssl-images-amazon.com', path: '/images/I/x1.png' }],
  });
  for (const leak of ['Sam', 'Example', '1Z999', '112-3456789', 'sam@', 'AbC123', 'sam-example']) assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.match(text, /buttons:\n {2}- return items\n {2}- print label/);
  assert.match(text, /host: images-na\.ssl-images-amazon\.com/);
  assert.equal(renderDiag(null), '');
});

test('command failures: people-needed ones are human, noise is dropped, code ones carry a component', () => {
  const human = classifyCommandFailure('TRACK_AMAZON', { error: 'Amazon is signed out' });
  assert.equal(human?.errorClass, 'auth');
  assert.ok(isHumanClass(human!.errorClass));
  assert.equal(classifyCommandFailure('VISIT_AMAZON', { blocked: true, error: 'blocked' })?.errorClass, 'captcha');
  assert.equal(classifyCommandFailure('TRACK_AMAZON', { error: 'tab closed' }), null);
  assert.equal(classifyCommandFailure('NOPE', { error: 'x' }), null);
  const sel = classifyCommandFailure('FETCH_RETURN_LABEL', { error: 'label image not found' });
  assert.equal(sel?.component, 'ext-fetch-return-label');
  assert.equal(sel?.errorClass, 'selector');
  const plan = classifyCommandFailure('SCRAPE_EGIFT', { error: 'no-open-button', step: 'openDelivery', runner: 'plan v3' });
  assert.equal(plan?.component, 'plan-egift');
  assert.equal(plan?.step, 'openDelivery');
  assert.equal(classifyCommandFailure('SCRAPE_EGIFT', { error: 'email-rejected', runner: 'plan v3' })?.errorClass, 'account');
  assert.equal(classifyCommandFailure('FETCH_CASHSTAR_EGIFT', { error: 'email-gate at afterGate', runner: 'plan v20' })?.errorClass, 'account');
  // A one-word error is not a free pass: a word outside the vocabulary never leaves, digits never leave.
  const word = classifyCommandFailure('TRACK_AMAZON', { error: 'Smithson-4471' });
  assert.equal(word?.code, '<w>-0');
  assert.ok(!/smithson|4471/i.test(JSON.stringify(word)));
  assert.equal(classifyCommandFailure('SCRAPE_EGIFT', { error: 'no-open-button', runner: 'plan v3' })?.code, 'no-open-button');
});

test('api errors: auth and rate limits are human, server errors are noise, 4xx is schema', () => {
  assert.equal(classifyApiError({ group: 'BG', endpoint: 'listOrders', status: 401 })?.errorClass, 'auth');
  assert.equal(classifyApiError({ group: 'BFMR', endpoint: 'deals', status: 429 })?.errorClass, 'rate-limit');
  assert.equal(classifyApiError({ group: 'BG', endpoint: 'listOrders', status: 503 }), null);
  const f = classifyApiError({ group: 'CC', endpoint: 'https://api.example.test/v2/payments/778899', status: 422, body: '{"error":"bad field amount 12.50"}' });
  assert.equal(f?.errorClass, 'schema');
  assert.equal(f?.component, 'api-cc');
  assert.ok(!/778899|example\.test|12\.50/.test(JSON.stringify(f)));
  assert.equal(classifyApiError({ group: 'Other', endpoint: 'x', status: 400 }), null);
});

test('thrown errors: infrastructure is dropped, others keep only the name and shaped message', () => {
  assert.equal(classifyThrown('api-route', 'route-500', Object.assign(new Error('x'), { code: 'P1001' })), null);
  const f = classifyThrown('api-route', 'route-500', new TypeError("Cannot read properties of undefined (reading 'sam@example.test')"), 'app/api/orders/route.ts');
  assert.equal(f?.errorClass, 'logic');
  assert.equal(f?.fields.error_name, 'TypeError');
  assert.ok(!JSON.stringify(f).includes('sam@'));
});

test('thrown errors: the top frame is read, and a stack of blank lines stays fast', () => {
  const e = new TypeError('x');
  e.stack = 'TypeError: x\n    at async loadOrders (/app/lib/orders.ts:10:5)\n    at next (/app/x.js:1:1)';
  assert.equal(classifyThrown('api-route', 'route-500', e)?.fields.top_frame, 'loadOrders');
  const slow = new Error('y');
  slow.stack = '\n'.repeat(200_000);
  const t0 = performance.now();
  assert.equal(classifyThrown('api-route', 'route-500', slow)?.fields.top_frame, undefined);
  assert.ok(performance.now() - t0 < 500);
});

test('carrier page failure carries the shaped page text', () => {
  const f = classifyCarrierPage('ups', 'Delivered Thursday 11/26/2026 to Sam Example at 123 Main St\nSign in');
  assert.equal(f.component, 'carrier-page');
  assert.ok(!/Sam|Main|2026/.test(f.sample));
});

test('the tally dedupes by fingerprint, sends only grown counts, and never files a fixture for a human class', async () => {
  const t = new FailureTally();
  const a = classifyCommandFailure('FETCH_RETURN_LABEL', { error: 'label image not found' })!;
  t.add(a, '2026-11-28'); t.add(a, '2026-11-29');
  t.add(classifyCommandFailure('TRACK_AMAZON', { error: 'signed out' })!, '2026-11-29');
  assert.equal(t.size, 2);
  const due = t.due();
  assert.equal(due.length, 2);
  const code = due.find(r => r.error_class === 'selector')!;
  assert.equal(code.count, 2);
  assert.equal(code.repo, EXTENSION_REPO);
  assert.ok(code.pointer?.files.includes('src/background/returnLabelRun.ts'));
  assert.match(code.fixture!.text, /Expected result:/);
  assert.match(code.fixture!.name, /^[a-z0-9._-]+$/);
  const human = due.find(r => r.error_class === 'auth')!;
  assert.equal(human.fixture, undefined);
  assert.equal(human.pointer, undefined);
  const posts: string[] = [];
  const lines = await reportFailures(t, { url: 'https://q.example.test', token: 't', repo: TRACKER_REPO }, (async (_u: unknown, init: { body: string }) => { posts.push(init.body); return { ok: true, status: 200 }; }) as unknown as typeof fetch);
  assert.equal(lines.length, 2);
  assert.equal(posts.length, 2);
  assert.equal(t.due().length, 0);
  t.add(a, '2026-11-30');
  assert.equal(t.due().length, 1);
  assert.deepEqual(await reportFailures(t, {}), []);
});

test('the fixture holds the expected result and the diagnostic, with no digits from the page', () => {
  const f = classifyCommandFailure('FETCH_RETURN_LABEL', { error: 'label image not found' })!;
  const text = fixtureFor(f, { title: 'Return 9912 for Sam', buttons: ['Print label'] });
  assert.match(text, /What failed: command-failed/);
  assert.match(text, /print label/);
  assert.ok(!/Sam|9912/.test(text));
});

test('an Amazon money mismatch is one logic report per order and field, with both amounts and the source, and nothing private', () => {
  const order = { id: 41, userEditedFields: null, sourceUrl: null };
  const f = classifyAmazonMoneyMismatch(order, { field: 'cost', stored: 10, page: 50 })!;
  assert.equal(f.signal, AMAZON_MONEY_SIGNAL);
  assert.equal(f.errorClass, 'logic');
  assert.deepEqual(f.fields, { platform: 'Amazon', field: 'cost', stored_value: '10.00', page_value: '50.00', stored_from: 'no-amazon-page-url (email or other import)', user_edited: 'no' });
  const t = new FailureTally();
  t.add(f, '2026-12-01');
  t.add(classifyAmazonMoneyMismatch(order, { field: 'cost', stored: 10, page: 50 })!, '2026-12-02'); // same order and field again
  t.add(classifyAmazonMoneyMismatch(order, { field: 'taxAmount', stored: 1, page: 4 })!, '2026-12-01');
  t.add(classifyAmazonMoneyMismatch({ ...order, id: 42 }, { field: 'cost', stored: 10, page: 50 })!, '2026-12-01');
  const due = t.due();
  assert.equal(due.length, 3);
  assert.ok(due.every(r => r.count === 1 && r.pointer?.files.includes('lib/amazonCompare.ts')));
  assert.ok(!JSON.stringify(due).includes('"id"') && !/41|42/.test(due[0].fixture!.text));
});

test('an Amazon money mismatch is not reported for other fields, odd values or a hand-edited field', () => {
  const d = (field: string, stored: unknown = 10, page: unknown = 50) => ({ field, stored, page });
  assert.equal(classifyAmazonMoneyMismatch({ id: 1 }, d('shippingAddress', '1 A St', '2 B St')), null);
  assert.equal(classifyAmazonMoneyMismatch({ id: 1 }, d('cost', 'x', 50)), null);
  assert.equal(classifyAmazonMoneyMismatch({ id: 1, userEditedFields: '["cost"]' }, d('cost')), null);
  assert.ok(classifyAmazonMoneyMismatch({ id: 1, userEditedFields: '["cardId"]', sourceUrl: 'https://www.amazon.com/gp/your-account/order-details?orderID=1' }, d('cost'))!.fields.stored_from === 'amazon-page-url');
});
