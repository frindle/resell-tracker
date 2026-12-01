'use strict';
// Regression: saveDiagnostics must return its fallback when capture fails; its
// catch block used to reference a const declared inside the try (ReferenceError).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-diag-'));
process.env.DATA_DIR = tmp;
process.env.TRACKER_URL = 'http://127.0.0.1:9';
process.env.TRACKER_USER_ID = '1';
const lib = require('./src/lib');

(async () => {
  // A null diag makes diag.summary() throw inside the try block.
  const out = await lib.saveDiagnostics({}, 'costco', 'unit-test', null);
  assert.strictEqual(out.diag, null, 'falls back to diag:null instead of throwing');
  console.log('test-save-diagnostics: ok');
})().catch(e => { console.error(e); process.exit(1); }).finally(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
