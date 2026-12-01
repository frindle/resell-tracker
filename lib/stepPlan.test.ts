import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createPublicKey, verify } from 'node:crypto';
import { validatePlanFile, loadPlans, plansEtag, plansResponse, parseNegotiation, planUnavailableFor } from './stepPlan.ts';

const url = (f: string) => new URL(`../config/${f}`, import.meta.url);
const text = readFileSync(url('plans.json'), 'utf8');

function withSecret<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.EXTENSION_SHARED_SECRET;
  if (value === undefined) delete process.env.EXTENSION_SHARED_SECRET; else process.env.EXTENSION_SHARED_SECRET = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env.EXTENSION_SHARED_SECRET; else process.env.EXTENSION_SHARED_SECRET = prev; }
}
const req = (headers: Record<string, string> = {}) => new Request('http://x/api/extension/plans', { headers });

test('the checked-in plans validate', () => {
  const r = validatePlanFile(JSON.parse(text));
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
});

test('validator rejects bad files', () => {
  const raw = JSON.parse(text);
  assert.equal(validatePlanFile({ ...raw, extra: 1 }).ok, false);
  assert.equal(validatePlanFile({ ...raw, version: 0 }).ok, false);
  assert.equal(validatePlanFile(null).ok, false);
  const name = Object.keys(raw.plans)[0];
  const evil = structuredClone(raw);
  evil.plans[name].hosts = ['evil.example.com'];
  assert.equal(validatePlanFile(evil).ok, false);
  const bogus = structuredClone(raw);
  bogus.plans[name].steps.push({ id: 'zz', do: 'eval', code: 'x' });
  assert.equal(validatePlanFile(bogus).ok, false);
});

test('serves the exact text, sig null when absent, and a sig when present', async () => {
  const a = loadPlans(text, null);
  assert.ok(a.ok);
  if (!a.ok) return;
  await withSecret(undefined, async () => {
    const res = plansResponse(req(), a);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('ETag'), a.etag);
    const body = await res.json();
    assert.equal(body.plans, text);
    assert.equal(body.sig, null);
  });
  const b = loadPlans(text, 'c2ln\n');
  assert.ok(b.ok);
  if (!b.ok) return;
  assert.equal(b.sig, 'c2ln');
  assert.notEqual(a.etag, b.etag);
  assert.equal(b.etag, plansEtag(b.file.version, text, 'c2ln'));
  assert.match(b.etag, /^"\d+-[0-9a-f]{16}"$/);
  await withSecret(undefined, async () => assert.equal((await plansResponse(req(), b).json()).sig, 'c2ln'));
});

test('304 on If-None-Match, 200 for a stale tag', () => {
  const l = loadPlans(text, null);
  assert.ok(l.ok);
  if (!l.ok) return;
  withSecret(undefined, () => {
    assert.equal(plansResponse(req({ 'If-None-Match': l.etag }), l).status, 304);
    assert.equal(plansResponse(req({ 'If-None-Match': '"1-0000000000000000"' }), l).status, 200);
  });
});

test('auth: 401 without the secret (even with a matching ETag); invalid file is 401 then 500', () => {
  const l = loadPlans(text, null);
  assert.ok(l.ok);
  if (!l.ok) return;
  withSecret('s3cret', () => {
    assert.equal(plansResponse(req(), l).status, 401);
    assert.equal(plansResponse(req({ 'X-Extension-Secret': 'nope', 'If-None-Match': l.etag }), l).status, 401);
    assert.equal(plansResponse(req({ 'X-Extension-Secret': 's3cret' }), l).status, 200);
    assert.equal(plansResponse(req({ 'X-Extension-Secret': 's3cret', 'If-None-Match': l.etag }), l).status, 304);
    const bad = loadPlans('{"nope":1}', null, () => {});
    assert.equal(plansResponse(req(), bad).status, 401);
    assert.equal(plansResponse(req({ 'X-Extension-Secret': 's3cret' }), bad).status, 500);
  });
});

test('an invalid or unparseable file logs one line and is answered with 500', () => {
  for (const t of ['{"version":1,"plans":{},"bogus":true}', 'not json']) {
    const lines: string[] = [];
    const l = loadPlans(t, null, m => lines.push(m));
    assert.equal(l.ok, false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[plans\] INVALID/);
    assert.equal(withSecret(undefined, () => plansResponse(req(), l)).status, 500);
  }
});

const pubFile = url('plans.pub');
test('config/plans.json.sig verifies against config/plans.pub', { skip: existsSync(pubFile) ? false : 'config/plans.pub is absent: signing is not set up yet, signature check skipped' }, () => {
  assert.ok(existsSync(url('plans.json.sig')), 'config/plans.pub exists, so config/plans.json.sig must exist (the sign-plans workflow writes it on the PR)');
  const x = Buffer.from(readFileSync(pubFile, 'utf8').trim(), 'base64').toString('base64url');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  const sig = Buffer.from(readFileSync(url('plans.json.sig'), 'utf8').trim(), 'base64');
  assert.equal(verify(null, readFileSync(url('plans.json')), key, sig), true, 'signature does not match config/plans.json: re-run the sign-plans workflow');
});

test('the bundled file has a format-2 amazonReturnLabel plan and maps FETCH_RETURN_LABEL to it', () => {
  const r = validatePlanFile(JSON.parse(text));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.ok(r.file.plans2?.amazonReturnLabel);
  assert.equal(r.file.commands?.FETCH_RETURN_LABEL, 'amazonReturnLabel');
  assert.ok(r.file.plans.egiftDelivery || Object.keys(r.file.plans).length > 0, 'format-1 plans stay');
});

test('a format-2 plan that does not validate rejects the file; a bad command mapping does too', () => {
  const raw = JSON.parse(text);
  const bad = structuredClone(raw);
  bad.plans.amazonReturnLabel.hosts = ['localhost'];
  assert.equal(validatePlanFile(bad).ok, false);
  const unk = structuredClone(raw);
  unk.commands.FETCH_RETURN_LABEL = 'noSuchPlan';
  assert.equal(validatePlanFile(unk).ok, false);
  const lower = structuredClone(raw);
  lower.commands = { fetch_return_label: 'amazonReturnLabel' };
  assert.equal(validatePlanFile(lower).ok, false);
  const shape = structuredClone(raw);
  shape.commands = ['x'];
  assert.equal(validatePlanFile(shape).ok, false);
});

test('parseNegotiation reads interp and step names and ignores junk', () => {
  assert.deepEqual(parseNegotiation('?interp=2&steps=open,wait,image'), { interp: 2, steps: ['open', 'wait', 'image'] });
  assert.deepEqual(parseNegotiation(''), { interp: null, steps: [] });
  assert.equal(parseNegotiation('?interp=abc').interp, null);
  assert.equal(parseNegotiation('?interp=0').interp, null);
  assert.deepEqual(parseNegotiation('?steps=ok,Bad Name,<x>,fine').steps, ['ok', 'fine']);
});

test('planUnavailableFor flags a newer interpreter or a step the extension lacks', () => {
  const r = validatePlanFile(JSON.parse(text));
  assert.ok(r.ok);
  if (!r.ok) return;
  const plan = r.file.plans2!.amazonReturnLabel;
  assert.equal(planUnavailableFor(plan, { interp: null, steps: [] }), null);
  assert.equal(planUnavailableFor({ ...plan, minInterpreter: 5 }, { interp: 2, steps: [] }), 'needs interpreter 5');
  assert.match(planUnavailableFor(plan, { interp: 2, steps: ['open'] }) ?? '', /^needs /);
});
