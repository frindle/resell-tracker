import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { validatePlanFile, loadPlans, plansEtag, plansResponse, parseNegotiation } from './stepPlan.ts';
import { endpointPath, ENDPOINT_PREFIX, INTERPRETER_VERSION } from './plan2.ts';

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
  for (const host of ['localhost', '10.0.0.5', 'printer.local', 'github.com', 'raw.githubusercontent.com', 'login.shop.example', 'www.examplebank.com', 'mail.example.com']) {
    const evil = structuredClone(raw);
    evil.plans[name].hosts = [host];
    assert.equal(validatePlanFile(evil).ok, false, host);
  }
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

// Hosts and endpoint names are plan data since interpreter 4: the signed file names them, and the bundled
// denylist and the /api/extension/ prefix (lib/plan2.ts) bound them.
function posts(o: unknown, acc: string[] = []): string[] {
  if (Array.isArray(o)) for (const v of o) posts(v, acc);
  else if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>;
    if (r.do === 'post' && typeof r.to === 'string') acc.push(r.to);
    for (const v of Object.values(r)) posts(v, acc);
  }
  return acc;
}

test('a new merchant host or endpoint is plan data: no bundled list has to change', () => {
  const raw = JSON.parse(text);
  const f2 = structuredClone(raw);
  f2.plans.trackCarrier.hosts = ['tools.newcarrier.example'];
  f2.plans.trackCarrier.steps = [{ id: 'send', do: 'post', to: 'carrier-page', data: { a: 1 } }];
  f2.plans.trackCarrier.minInterpreter = 4;
  const ok = validatePlanFile(f2);
  assert.equal(ok.ok, true, ok.ok ? '' : ok.reason);
  // An extension older than interpreter 4 knows only `result` and `egift`: the plan has to say it needs 4.
  f2.plans.trackCarrier.minInterpreter = 3;
  const old = validatePlanFile(f2);
  assert.equal(old.ok, false);
  assert.match(old.ok ? '' : old.reason, /minInterpreter 4/);
  assert.ok(INTERPRETER_VERSION >= 4);
});

test('a post names an endpoint, never a path, and never a control endpoint', () => {
  assert.equal(ENDPOINT_PREFIX, '/api/extension/');
  assert.equal(endpointPath('result'), '/api/extension/plan-result');
  assert.equal(endpointPath('egift'), '/api/extension/egift');
  assert.equal(endpointPath('carrier-page'), '/api/extension/carrier-page');
  for (const bad of ['pair', 'commands', 'plans', 'scrape-config', 'plan-result', '../admin', 'a/b', '/api/users', 'Egift', 'a.b', 'a%2Fb', 'a?b', '', 'x'.repeat(41), 7, null]) {
    assert.equal(endpointPath(bad), null, String(bad));
  }
  const raw = JSON.parse(text);
  for (const to of ['pair', 'commands', '../admin', '/api/users']) {
    const f = structuredClone(raw);
    f.plans.trackCarrier.steps = [{ id: 'send', do: 'post', to, data: { a: 1 } }];
    f.plans.trackCarrier.minInterpreter = 4;
    const r = validatePlanFile(f);
    assert.equal(r.ok, false, to);
    assert.match(r.ok ? '' : r.reason, /not an endpoint name/);
  }
});

test('every endpoint the checked-in plans post to is a route of this tracker', () => {
  const raw = JSON.parse(text);
  const names = posts(raw.plans);
  assert.ok(names.length > 0);
  for (const to of new Set(names)) {
    const p = endpointPath(to);
    assert.ok(p, `"${to}" is not an endpoint name`);
    const segment = (p as string).slice(ENDPOINT_PREFIX.length);
    assert.ok(existsSync(new URL(`../app/api/extension/${segment}/route.ts`, import.meta.url)), `app/api/extension/${segment}/route.ts is missing`);
  }
});

// Extensions before 2.0.0 check a format-1 plan against their own bundled lists and reject the WHOLE file when it
// names another host or endpoint. Format-2 plans are safe: an old extension only sets such a plan aside. Drop this
// test when no 1.x extension is in use.
test('format-1 plans keep to what 1.x extensions accept (write new plans in format 2)', () => {
  const raw = JSON.parse(text);
  for (const [name, plan] of Object.entries(raw.plans as Record<string, { format?: number; hosts: string[] }>)) {
    if (plan.format === 2) continue;
    assert.deepEqual(plan.hosts, ['www.memberedelivery.com'], `${name}: host`);
    assert.deepEqual([...new Set(posts(plan))], ['egift'], `${name}: endpoint`);
  }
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
  assert.deepEqual(parseNegotiation('?interp=2&steps=open,wait,image'), { interp: 2, steps: ['open', 'wait', 'image'], caps: [] });
  assert.deepEqual(parseNegotiation(''), { interp: null, steps: [], caps: [] });
  assert.equal(parseNegotiation('?interp=abc').interp, null);
  assert.equal(parseNegotiation('?interp=0').interp, null);
  assert.deepEqual(parseNegotiation('?steps=ok,Bad Name,<x>,fine').steps, ['ok', 'fine']);
  assert.deepEqual(parseNegotiation('?interp=3&caps=debugger,pageWindow,<x>').caps, ['debugger', 'pageWindow']);
});

