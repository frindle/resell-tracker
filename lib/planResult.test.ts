import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePlanResult, dispatchPlanResult, amazonReturnLabelRequest, checkAmazonLabelCommand, readTextCapped, MAX_RESULT_FILES, type PlanResultRegistry } from './planResult.ts';

const B64 = Buffer.from('abc').toString('base64');
const good = (over: Record<string, unknown> = {}) => ({
  commandId: 4, plan: 'amazonReturnLabel', planVersion: 2, data: { orderId: 7, rmaId: 'QxTestAbcRRMA' },
  files: [{ role: 'label', mime: 'image/png', b64: B64 }], ...over,
});
const err = (b: unknown) => { const r = parsePlanResult(b); return r.ok ? null : r.error; };

test('a good result parses', () => {
  const r = parsePlanResult(good());
  assert.ok(r.ok);
  if (r.ok) { assert.equal(r.value.plan, 'amazonReturnLabel'); assert.equal(r.value.files.length, 1); assert.equal(r.value.commandId, 4); }
});

test('data, files and commandId are optional', () => {
  const r = parsePlanResult({ plan: 'p', planVersion: 1 });
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual([r.value.commandId, r.value.data, r.value.files], [null, {}, []]);
});

test('each rejection', () => {
  assert.match(err(null) ?? '', /object/);
  assert.match(err(good({ plan: 'bad name' })) ?? '', /plan/);
  assert.match(err(good({ plan: 5 })) ?? '', /plan/);
  assert.match(err(good({ planVersion: 1.5 })) ?? '', /planVersion/);
  assert.match(err(good({ commandId: 0 })) ?? '', /commandId/);
  assert.match(err(good({ data: [] })) ?? '', /data/);
  assert.match(err(good({ files: 'x' })) ?? '', /files/);
  assert.match(err(good({ files: Array(MAX_RESULT_FILES + 1).fill({ role: 'a', mime: 'image/png', b64: B64 }) })) ?? '', /files/);
  assert.match(err(good({ files: [{ role: '1x', mime: 'image/png', b64: B64 }] })) ?? '', /role/);
  assert.match(err(good({ files: [{ role: 'a', mime: 'text/html', b64: B64 }] })) ?? '', /type/);
  assert.match(err(good({ files: [{ role: 'a', mime: 'image/png', b64: 'not base64!' }] })) ?? '', /base64/);
  assert.match(err(good({ files: [{ role: 'a', mime: 'image/png', b64: B64 }, { role: 'a', mime: 'image/png', b64: B64 }] })) ?? '', /duplicate/);
});

test('dispatch runs the handler for the plan with the checked context', async () => {
  const seen: unknown[] = [];
  const reg: PlanResultRegistry = { amazonReturnLabel: async ctx => { seen.push(ctx); return { status: 200, json: { ok: true } }; } };
  const r = parsePlanResult(good());
  assert.ok(r.ok);
  if (!r.ok) return;
  const a = await dispatchPlanResult(reg, 9, r.value);
  assert.deepEqual(a, { status: 200, json: { ok: true } });
  assert.equal((seen[0] as { userId: number }).userId, 9);
});

test('an unknown plan is a 404, including prototype names, and a throwing handler is a 500 without detail', async () => {
  const r = parsePlanResult(good({ plan: 'nope' }));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal((await dispatchPlanResult({}, 1, r.value)).status, 404);
  const p = parsePlanResult(good({ plan: 'constructor' }));
  assert.ok(p.ok);
  if (p.ok) assert.equal((await dispatchPlanResult({}, 1, p.value)).status, 404);
  const boom: PlanResultRegistry = { nope: async () => { throw new Error('secret detail 12345'); } };
  const a = await dispatchPlanResult(boom, 1, r.value);
  assert.equal(a.status, 500);
  assert.equal(JSON.stringify(a).includes('secret'), false);
});

test('amazonReturnLabelRequest maps files to parts and drops unknown roles', () => {
  const body = amazonReturnLabelRequest(
    { orderId: 7, rmaId: 'QxTestAbcRRMA', returnTracking: '1Z999AA10123456784' },
    [{ role: 'qr', mime: 'image/png', b64: B64 }, { role: 'page', mime: 'application/pdf', b64: B64 }, { role: 'junk', mime: 'image/png', b64: B64 }],
  );
  assert.deepEqual(body, {
    orderId: 7, store: 'amazon', rmaId: 'QxTestAbcRRMA', returnTracking: '1Z999AA10123456784',
    parts: [{ role: 'qr', data: B64 }, { role: 'page', data: B64 }],
  });
  assert.equal('returnTracking' in amazonReturnLabelRequest({ orderId: 1, rmaId: 'x', returnTracking: null }, []), false);
});

const LABEL_URL = 'https://www.amazon.com/spr/returns/label/0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f?rmaId=QxTestAbcRRMA';
const cmd = (over: Record<string, unknown> = {}, type = 'FETCH_RETURN_LABEL', status = 'running') =>
  ({ type, status, payload: JSON.stringify({ orderId: 7, store: 'amazon', rmaId: 'QxTestAbcRRMA', labelUrl: LABEL_URL, ...over }) });
const DATA = { orderId: 7, rmaId: 'QxTestAbcRRMA' };

test('checkAmazonLabelCommand accepts a matching running label command, mapped or RUN_PLAN', () => {
  assert.equal(checkAmazonLabelCommand(cmd(), DATA), null);
  const run = { type: 'RUN_PLAN', status: 'running', payload: JSON.stringify({ plan: 'amazonReturnLabel', inputs: { orderId: 7, rmaId: 'QxTestAbcRRMA', labelUrl: LABEL_URL } }) };
  assert.equal(checkAmazonLabelCommand(run, DATA), null);
});

test('checkAmazonLabelCommand refuses a missing or idle command, a store other than amazon, and any id or url mismatch', () => {
  assert.match(checkAmazonLabelCommand(null, DATA) ?? '', /unknown command/);
  assert.match(checkAmazonLabelCommand(cmd({}, 'FETCH_RETURN_LABEL', 'done'), DATA) ?? '', /not running/);
  assert.match(checkAmazonLabelCommand(cmd({}, 'SYNC_AMAZON'), DATA) ?? '', /not a label command/);
  assert.match(checkAmazonLabelCommand(cmd({ store: 'walmart' }), DATA) ?? '', /store/);
  assert.match(checkAmazonLabelCommand(cmd(), { ...DATA, rmaId: 'OtherRmaId99' }) ?? '', /rmaId does not match/);
  assert.match(checkAmazonLabelCommand(cmd(), { ...DATA, orderId: 8 }) ?? '', /orderId does not match/);
  assert.match(checkAmazonLabelCommand(cmd({ labelUrl: LABEL_URL.replace('QxTestAbcRRMA', 'OtherRmaId99') }), DATA) ?? '', /rmaId mismatch/);
  assert.match(checkAmazonLabelCommand(cmd({ labelUrl: LABEL_URL + '&rmaId=OtherRmaId99' }), DATA) ?? '', /rmaId mismatch/);
  assert.match(checkAmazonLabelCommand(cmd({ labelUrl: LABEL_URL.replace('www.amazon.com', 'evil.example.com') }), DATA) ?? '', /host/);
  assert.match(checkAmazonLabelCommand(cmd({ labelUrl: 'https://www.amazon.com/other?rmaId=QxTestAbcRRMA' }), DATA) ?? '', /path/);
  const other = { type: 'RUN_PLAN', status: 'running', payload: JSON.stringify({ plan: 'somethingElse', inputs: {} }) };
  assert.match(checkAmazonLabelCommand(other, DATA) ?? '', /another plan/);
});

test('readTextCapped stops reading an oversized body and returns null; a small one comes back whole', async () => {
  const mk = (chunks: string[], len?: string) => new Request('https://x.example/', {
    method: 'POST', headers: len ? { 'content-length': len } : {},
    body: new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new TextEncoder().encode(x)); c.close(); } }), duplex: 'half',
  } as RequestInit);
  assert.equal(await readTextCapped(mk(['abc', 'def']), 10), 'abcdef');
  assert.equal(await readTextCapped(mk(['abcdef', 'ghijkl']), 10), null);
  const declared = { headers: { get: (n: string) => (n === 'content-length' ? '999' : null) }, body: null };
  assert.equal(await readTextCapped(declared, 10), null);
});
