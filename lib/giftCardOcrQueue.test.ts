/** Queue / local-service selection in giftCardOcr.ts (`npm test` picks this up). Synthetic data only. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ocrPost } from './giftCardOcr.ts';

const realFetch = globalThis.fetch;
const calls: { url: string; headers: Record<string, string> }[] = [];

function stub(impl: (url: string) => Response | Error) {
  calls.length = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    const r = impl(url);
    if (r instanceof Error) throw r;
    return r;
  }) as typeof fetch;
}

function env(queue?: string) {
  process.env.GIFTCARD_OCR_URL = 'http://local-ocr:8080';
  if (queue) {
    process.env.GIFTCARD_OCR_QUEUE_URL = queue;
    process.env.GIFTCARD_OCR_QUEUE_TOKEN = 'test-token';
  } else {
    delete process.env.GIFTCARD_OCR_QUEUE_URL;
    delete process.env.GIFTCARD_OCR_QUEUE_TOKEN;
  }
}

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test('no queue url: straight to the local service, no token', async () => {
  env();
  stub(() => new Response('{}'));
  await ocrPost('ocr', 'variants=a', new FormData(), 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://local-ocr:8080/ocr?variants=a');
  assert.equal(calls[0].headers.Authorization, undefined);
});

test('queue url: queue path, bearer token and deadline header', async () => {
  env('http://queue:9000/');
  stub(() => new Response('{}'));
  await ocrPost('orient', '', new FormData(), 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://queue:9000/api/ocr/orient');
  assert.equal(calls[0].headers.Authorization, 'Bearer test-token');
  assert.ok(Number(calls[0].headers['X-OCR-Deadline']) > Date.now());
});

test('queue unreachable: falls back once to the local service without the token', async () => {
  env('http://queue:9000');
  stub((url) => (url.startsWith('http://queue') ? new TypeError('fetch failed') : new Response('{}')));
  const res = await ocrPost('ocr', '', new FormData(), 1000);
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.url), ['http://queue:9000/api/ocr', 'http://local-ocr:8080/ocr']);
  assert.equal(calls[1].headers.Authorization, undefined);
});

test('queue answers 504: returned as is, no fallback', async () => {
  env('http://queue:9000');
  stub(() => new Response('{"ok":false}', { status: 504 }));
  const res = await ocrPost('ocr', '', new FormData(), 1000);
  assert.equal(res.status, 504);
  assert.equal(calls.length, 1);
});

test('our own timeout is not a connection error: no fallback', async () => {
  env('http://queue:9000');
  const t = new Error('timed out');
  t.name = 'TimeoutError';
  stub(() => t);
  await assert.rejects(ocrPost('ocr', '', new FormData(), 1000), { name: 'TimeoutError' });
  assert.equal(calls.length, 1);
});
