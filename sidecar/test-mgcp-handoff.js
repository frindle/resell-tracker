'use strict';
// Bot-check handoff: the sidecar queues one SCRAPE_MGCP for the Chrome extension, payload unchanged.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-handoff-'));
process.env.TRACKER_URL = 'http://tracker.example.test';
process.env.TRACKER_USER_ID = '1';
try { require.resolve('playwright-core'); } catch (_) {
  const Module = require('module');
  const origLoad = Module._load;
  Module._load = function (request, ...rest) { return request === 'playwright-core' ? { chromium: {} } : origLoad.call(this, request, ...rest); };
}
const lib = require('./src/lib');

(async () => {
  const calls = [];
  global.fetch = async (url, opts) => { calls.push({ url: String(url), opts }); return { ok: true, status: 201, json: async () => ({ id: 7 }), text: async () => '{"id":7}' }; };
  await lib.queueMgcpForExtension(42);
  assert.strictEqual(calls.length, 1);
  assert(calls[0].url.endsWith('/api/extension/commands'));
  assert.strictEqual(calls[0].opts.method, 'POST');
  assert.deepStrictEqual(JSON.parse(calls[0].opts.body), { type: 'SCRAPE_MGCP', targetBrowser: 'chrome', payload: { orderId: 42 } });
  console.log('test-mgcp-handoff: ok');
})().catch(e => { console.error(e); process.exit(1); }).finally(() => fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }));
