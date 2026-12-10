import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonReturnEmail } from './amazonReturnEmail.ts';
import { fetchQrImage, QR_MAX_BYTES } from './amazonQrFetch.ts';
import {
  queueAmazonReturnLabelFetches, stuckFetchCutoff, type QueueDeps, type LabelOrder,
} from './amazonReturnLabelQueue.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

const CONTRACT = '11111111-2222-4333-8444-555555555555';
const PREP = `https://www.amazon.com/spr/returns/prep?contractId=${CONTRACT}&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002&ingress=prep_email`;
const BODY = `Your return request is confirmed. View return request (${PREP}) Order # 111-0000001-0000002 Reason for return: Damaged`;
const SUBJECT = 'Return request confirmed for Example Headset';
const parse = (html: string) => parseAmazonReturnEmail({ subject: SUBJECT, body: BODY, html, receivedAt: new Date('2026-01-20T12:00:00Z') });

test('parses the QR image by alt text', () => {
  const r = parse('<p>hi</p><img alt="QR Code Label" src="https://example-bucket.s3.amazonaws.com/qr/abc.png">');
  assert.equal(r?.qrImageUrl, 'https://example-bucket.s3.amazonaws.com/qr/abc.png');
});

test('tolerates attribute order, quotes, line wraps and entities', () => {
  const r = parse("<IMG\n  width=100\n  src='https://example-bucket.s3.amazonaws.com/qr/abc.png?a=1&amp;b=2'\n  ALT = 'qr code'\n/>");
  assert.equal(r?.qrImageUrl, 'https://example-bucket.s3.amazonaws.com/qr/abc.png?a=1&b=2');
});

test('parses by amazonaws host containing qr when alt is missing', () => {
  assert.equal(parse('<img src="https://example-qr-bucket.s3.amazonaws.com/x.png">')?.qrImageUrl, 'https://example-qr-bucket.s3.amazonaws.com/x.png');
});

test('rejects a non-amazonaws host without a QR alt, and non-https', () => {
  assert.equal(parse('<img src="https://example.com/qr/abc.png">')?.qrImageUrl, null);
  assert.equal(parse('<img alt="QR Code" src="http://example-bucket.s3.amazonaws.com/qr/abc.png">')?.qrImageUrl, null);
  assert.equal(parse('<img alt="logo" src="https://example-bucket.s3.amazonaws.com/logo.png">')?.qrImageUrl, null);
});

const img = (bytes: Uint8Array, type = 'image/png') =>
  new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': type } });
const GOOD = 'https://example-bucket.s3.amazonaws.com/qr/abc.png';

test('fetch: downloads a good image', async () => {
  const out = await fetchQrImage(GOOD, (async () => img(new Uint8Array([1, 2, 3]))) as typeof fetch);
  assert.deepEqual([...(out ?? [])], [1, 2, 3]);
});

test('fetch: rejects a host outside Amazon', async () => {
  let called = false;
  const out = await fetchQrImage('https://example.com/qr.png', (async () => { called = true; return img(new Uint8Array(1)); }) as typeof fetch);
  assert.equal(out, null);
  assert.equal(called, false);
});

test('fetch: follows an Amazon redirect but rejects one to another host', async () => {
  const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
  const ok = await fetchQrImage(GOOD, (async (u: string) =>
    u === GOOD ? redirect('https://other.s3.amazonaws.com/q.png') : img(new Uint8Array([9]))) as unknown as typeof fetch);
  assert.deepEqual([...(ok ?? [])], [9]);
  const bad = await fetchQrImage(GOOD, (async () => redirect('https://203.0.113.5/q.png')) as typeof fetch);
  assert.equal(bad, null);
});

test('fetch: gives up after 3 redirects', async () => {
  const out = await fetchQrImage(GOOD, (async () => new Response(null, { status: 302, headers: { location: GOOD } })) as typeof fetch);
  assert.equal(out, null);
});

test('fetch: rejects oversize (streamed) and wrong content type', async () => {
  assert.equal(await fetchQrImage(GOOD, (async () => img(new Uint8Array(QR_MAX_BYTES + 1))) as typeof fetch), null);
  assert.equal(await fetchQrImage(GOOD, (async () => img(new Uint8Array(10), 'text/html')) as typeof fetch), null);
});

type Row = { rmaId: string; status: string; updatedAt: Date };
function harness(order: LabelOrder, opts: { qr?: boolean; saveStatus?: number } = {}) {
  const rows: Row[] = [];
  const saved: unknown[] = [];
  const deps: QueueDeps = {
    ordersByNumber: async () => [order],
    hasAttachment: async () => false,
    hasCommand: async rma => rows.some(r => r.rmaId === rma && ['pending', 'running', 'done'].includes(r.status)),
    createCommand: async p => { rows.push({ rmaId: JSON.parse(p).rmaId, status: 'pending', updatedAt: new Date() }); },
    reapStuck: async () => {
      let n = 0;
      for (const r of rows) if (r.status === 'running' && r.updatedAt < stuckFetchCutoff(new Date())) { r.status = 'failed'; n++; }
      return n;
    },
    fetchQr: async () => (opts.qr ? Buffer.from([1, 2, 3]) : null),
    saveQr: async (_u, body) => { saved.push(body); return { status: opts.saveStatus ?? 200, json: {} }; },
  };
  return { rows, saved, deps };
}
const email = (qrImageUrl: string | null) => ({
  amazonReturn: { orderNumber: '111-0000001-0000002', contractId: CONTRACT, rmaId: 'QxTestAbcRRMA', labelUrl: 'https://www.amazon.com/x', dropOffBy: null, carrier: null, reason: null, refundSubtotal: null, qrImageUrl },
}) as unknown as ParsedEmailOrder;
const order = (blockedAddressPattern: string | null, darkbloomCategory: string | null): LabelOrder => ({ id: 7, userId: 1, blockedAddressPattern, darkbloomCategory });

test('blocked non-Darkbloom order is skipped (email and extension paths)', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order('TOWN, ST', null), { qr: true });
  const r = await queueAmazonReturnLabelFetches([email(GOOD), email(null)], h.deps);
  assert.deepEqual([r.queued, r.saved, h.rows.length, h.saved.length], [0, 0, 0, 0]);
});

test('blocked Darkbloom order and unblocked order still get labels', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const a = harness(order('TOWN, ST', 'supplies'));
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], a.deps)).queued, 1);
  const b = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], b.deps)).queued, 1);
});

test('QR from the email is saved without the scrape flag', async () => {
  delete process.env.AMAZON_RETURN_LABEL_FETCH;
  const h = harness(order(null, null), { qr: true });
  const r = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.deepEqual([r.saved, r.queued, h.rows.length], [1, 0, 0]);
  assert.equal((h.saved[0] as { parts: { role: string }[] }).parts[0].role, 'qr');
});

test('failed QR download falls back to the extension command, only when the flag is on', async () => {
  delete process.env.AMAZON_RETURN_LABEL_FETCH;
  const off = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], off.deps)).queued, 0);
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const on = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], on.deps)).queued, 1);
  const badSave = harness(order(null, null), { qr: true, saveStatus: 400 });
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], badSave.deps)).queued, 1);
});

test('a 20-minute running row is reaped and the rma can be re-queued', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null));
  h.rows.push({ rmaId: 'QxTestAbcRRMA', status: 'running', updatedAt: new Date(Date.now() - 20 * 60 * 1000) });
  const r = await queueAmazonReturnLabelFetches([email(null)], h.deps);
  assert.equal(r.queued, 1);
  assert.equal(h.rows[0].status, 'failed');
});

test('a 5-minute running row is left alone', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null));
  h.rows.push({ rmaId: 'QxTestAbcRRMA', status: 'running', updatedAt: new Date(Date.now() - 5 * 60 * 1000) });
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], h.deps)).queued, 0);
});
