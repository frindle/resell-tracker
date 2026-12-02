import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SIGNED_PLANS_URL, MAX_PLANS_BYTES, applyFetched, checkSignedPair, decide, decodeSaved, encodeSaved, fetchSignedPair,
  planPublicKey, signedPlansBase, startState, type FetchLike, type PlansState, type SignedPlans,
} from './plansSource.ts';

const configFile = (f: string) => new URL(`../config/${f}`, import.meta.url);
const TEXT = readFileSync(configFile('plans.json'), 'utf8');
const VERSION: number = JSON.parse(TEXT).version;

// A throwaway key pair per run: the real signing key exists only as a GitHub Actions secret.
function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  const pubText = `${Buffer.from(x, 'base64url').toString('base64')}\n`;
  return { privateKey, pubText, key: planPublicKey(pubText) as KeyObject, pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string };
}
const K = newKey();
const bytes = (s: string) => Buffer.from(s, 'utf8');
const sigOf = (data: Uint8Array, k = K) => `${sign(null, data, k.privateKey).toString('base64')}\n`;
/** The checked-in plans with another version number, as text. */
const withVersion = (v: number) => JSON.stringify({ ...JSON.parse(TEXT), version: v }, null, 2);
function signed(text: string, k = K): SignedPlans {
  const c = checkSignedPair(bytes(text), sigOf(bytes(text), k), k.key);
  assert.equal(c.ok, true, c.ok ? '' : c.reason);
  return (c as { ok: true; plans: SignedPlans }).plans;
}
const reason = (c: { ok: boolean; reason?: string }) => (c.ok ? 'ok' : String(c.reason));

test('a signed pair verifies and is served as the exact text with its signature', () => {
  assert.ok(K.key, 'the generated public key parses');
  const sig = sigOf(bytes(TEXT));
  const c = checkSignedPair(bytes(TEXT), sig, K.key);
  assert.equal(c.ok, true, reason(c));
  if (!c.ok) return;
  assert.equal(c.plans.text, TEXT);
  assert.equal(c.plans.sig, sig.trim());
  assert.equal(c.plans.file.version, VERSION);
  assert.deepEqual(JSON.parse(c.plans.body), { plans: TEXT, sig: sig.trim() });
});

test('an unsigned, tampered, wrongly signed or invalid pair is refused', () => {
  const sig = sigOf(bytes(TEXT));
  assert.match(reason(checkSignedPair(bytes(`${TEXT} `), sig, K.key)), /does not verify/);
  assert.match(reason(checkSignedPair(bytes(TEXT.replace('www.fedex.com', 'www.fedex.co')), sig, K.key)), /does not verify/);
  assert.match(reason(checkSignedPair(bytes(TEXT), sigOf(bytes(TEXT), newKey()), K.key)), /does not verify/);
  for (const junk of ['', '\n', 'not a signature', 'AAAA', `${'A'.repeat(88)}`, `${sig.trim()}AAAA`]) {
    assert.match(reason(checkSignedPair(bytes(TEXT), junk, K.key)), /not an Ed25519 signature/, JSON.stringify(junk));
  }
  assert.match(reason(checkSignedPair(bytes(TEXT), 'A'.repeat(5000), K.key)), /too large/);
  assert.match(reason(checkSignedPair(new Uint8Array(0), sig, K.key)), /empty or too large/);
  assert.match(reason(checkSignedPair(new Uint8Array(MAX_PLANS_BYTES + 1), sig, K.key)), /empty or too large/);
  // A valid signature is not enough: the file must also pass the plan validator.
  const notJson = bytes('{ nope');
  assert.match(reason(checkSignedPair(notJson, sigOf(notJson), K.key)), /signed but not valid/);
  const extraKey = bytes(JSON.stringify({ ...JSON.parse(TEXT), hosts: ['www.example.com'] }));
  assert.match(reason(checkSignedPair(extraKey, sigOf(extraKey), K.key)), /signed but not valid/);
  const deniedHost = JSON.parse(TEXT);
  deniedHost.plans.trackCarrier.hosts = ['github.com'];
  const denied = bytes(JSON.stringify(deniedHost));
  assert.match(reason(checkSignedPair(denied, sigOf(denied), K.key)), /signed but not valid.*denylist/);
  const notUtf8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
  assert.match(reason(checkSignedPair(notUtf8, sigOf(notUtf8), K.key)), /not UTF-8/);
});

test('planPublicKey takes a base64 raw 32-byte key and nothing else', () => {
  assert.ok(planPublicKey(K.pubText));
  for (const junk of [null, undefined, '', 'hello', Buffer.alloc(31).toString('base64'), Buffer.alloc(33).toString('base64'), `${K.pubText.trim()}!`]) {
    assert.equal(planPublicKey(junk), null, String(junk));
  }
});

test('versions only go up: an older or same-version pair never replaces a verified one', () => {
  const v5 = signed(withVersion(VERSION + 1));
  const v6 = signed(withVersion(VERSION + 2));
  const v5other = signed(`${withVersion(VERSION + 1)}\n`);
  const at5: PlansState = { served: v5, verified: true, source: 'saved' };
  assert.equal(decide(at5, v6), 'take');
  assert.equal(decide(at5, v5), 'same');
  assert.equal(decide(at5, signed(withVersion(VERSION))), 'older');
  assert.equal(decide(at5, v5other), 'conflict');
  // An unsigned or invalid served file gives way to any verified pair, also one with a lower version.
  assert.equal(decide({ served: { ...v6, sig: null }, verified: false, source: 'image' }, v5), 'take');
  assert.equal(decide({ served: { ok: false, error: 'x' }, verified: false, source: 'image' }, v5), 'take');

  const up = applyFetched(at5, { ok: true, plans: v6 });
  assert.equal(up.taken, true);
  assert.deepEqual([up.state.verified, up.state.source, up.state.served.ok && up.state.served.etag], [true, 'github', v6.etag]);
  assert.match(String(up.note), /serving signed plans version/);
  const same = applyFetched(at5, { ok: true, plans: v5 });
  assert.deepEqual([same.taken, same.note, same.state], [false, null, at5]);
  const back = applyFetched(up.state, { ok: true, plans: v5 });
  assert.equal(back.taken, false);
  assert.equal(back.state, up.state);
  assert.match(String(back.note), /older than the served version/);
  const clash = applyFetched(at5, { ok: true, plans: v5other });
  assert.equal(clash.taken, false);
  assert.match(String(clash.note), /version must go up/);
  const failed = applyFetched(at5, { ok: false, reason: 'the signature does not verify' });
  assert.deepEqual([failed.taken, failed.state], [false, at5]);
  assert.match(String(failed.note), /ignored: the signature does not verify/);
});

test('the saved copy round-trips and is checked again in full', () => {
  const p = signed(TEXT);
  const back = decodeSaved(encodeSaved(p), K.key);
  assert.equal(back.ok, true, reason(back));
  assert.equal(back.ok && back.plans.etag, p.etag);
  const tampered = JSON.stringify({ plans: TEXT.replace('www.ups.com', 'www.ups.co'), sig: p.sig });
  assert.match(reason(decodeSaved(tampered, K.key)), /does not verify/);
  assert.match(reason(decodeSaved(encodeSaved(p), newKey().key)), /does not verify/);
  assert.match(reason(decodeSaved('{ nope', K.key)), /not JSON/);
  assert.match(reason(decodeSaved('{"plans":1}', K.key)), /not a plans and sig pair/);
  assert.match(reason(decodeSaved('null', K.key)), /not a plans and sig pair/);
});

test('startup serves the verified copy with the highest version, else the image unsigned', () => {
  const quiet = () => {};
  const good = sigOf(bytes(TEXT));
  const stale = sigOf(bytes(`${TEXT} `));
  const newer = signed(withVersion(VERSION + 1));
  const older = signed(withVersion(VERSION - 1));

  // No public key (signing not set up): the image's files as they are.
  const plain = startState({ text: TEXT, sig: good, saved: null, key: null }, quiet);
  assert.deepEqual([plain.verified, plain.source, plain.served.ok && plain.served.sig], [false, 'image', good.trim()]);

  const image = startState({ text: TEXT, sig: good, saved: null, key: K.key }, quiet);
  assert.deepEqual([image.verified, image.source, image.served.ok && image.served.sig], [true, 'image', good.trim()]);

  // A stale or missing .sig in the image is normal (signing happens after the merge): unsigned, one log line.
  for (const sig of [stale, null, '']) {
    const lines: string[] = [];
    const s = startState({ text: TEXT, sig, saved: null, key: K.key }, m => lines.push(m));
    assert.deepEqual([s.verified, s.source, s.served.ok && s.served.sig, s.served.ok && s.served.text], [false, 'image', null, TEXT]);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /unsigned/);
  }

  const fromSaved = startState({ text: TEXT, sig: stale, saved: encodeSaved(newer), key: K.key }, quiet);
  assert.deepEqual([fromSaved.verified, fromSaved.source, fromSaved.served.ok && fromSaved.served.etag], [true, 'saved', newer.etag]);
  // A verified older copy still beats an unsigned image file: extensions ignore unsigned plans.
  const olderSaved = startState({ text: TEXT, sig: stale, saved: encodeSaved(older), key: K.key }, quiet);
  assert.deepEqual([olderSaved.verified, olderSaved.source], [true, 'saved']);
  // Both verified: the higher version wins, and the image wins a tie.
  assert.equal(startState({ text: TEXT, sig: good, saved: encodeSaved(newer), key: K.key }, quiet).source, 'saved');
  assert.equal(startState({ text: TEXT, sig: good, saved: encodeSaved(older), key: K.key }, quiet).source, 'image');
  assert.equal(startState({ text: TEXT, sig: good, saved: encodeSaved(signed(TEXT)), key: K.key }, quiet).source, 'image');

  // A bad saved copy is logged and ignored.
  const lines: string[] = [];
  const badSaved = startState({ text: TEXT, sig: good, saved: JSON.stringify({ plans: `${TEXT} `, sig: good.trim() }), key: K.key }, m => lines.push(m));
  assert.deepEqual([badSaved.verified, badSaved.source], [true, 'image']);
  assert.match(lines.join('\n'), /saved signed copy is ignored/);

  const none = startState({ text: null, sig: null, saved: null, key: K.key }, quiet);
  assert.equal(none.served.ok, false);
  assert.equal(startState({ text: null, sig: null, saved: encodeSaved(newer), key: K.key }, quiet).source, 'saved');
  assert.equal(startState({ text: null, sig: null, saved: null, key: null }, quiet).served.ok, false);
});

function fakeFetch(files: Record<string, { status?: number; body?: Uint8Array } | Error>, seen: { url: string; init: unknown }[] = []): FetchLike {
  return async (url, init) => {
    seen.push({ url, init });
    const f = files[url.slice(url.lastIndexOf('/') + 1)];
    if (f instanceof Error) throw f;
    const status = f?.status ?? (f ? 200 : 404);
    const body = f?.body ?? new Uint8Array(0);
    return { ok: status >= 200 && status < 300, status, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer };
  };
}

test('the fetch takes a good pair and reports everything else without throwing', async () => {
  const base = 'https://plans.example.com/signed';
  const next = withVersion(VERSION + 1);
  const pair = { 'plans.json': { body: bytes(next) }, 'plans.json.sig': { body: bytes(sigOf(bytes(next))) } };
  const seen: { url: string; init: unknown }[] = [];
  const good = await fetchSignedPair(base, K.key, fakeFetch(pair, seen));
  assert.equal(good.ok, true, reason(good));
  assert.equal(good.ok && good.plans.file.version, VERSION + 1);
  assert.deepEqual(seen.map(s => s.url).sort(), [`${base}/plans.json`, `${base}/plans.json.sig`]);
  for (const s of seen) {
    const init = s.init as { cache: string; redirect: string; signal: unknown };
    assert.deepEqual([init.cache, init.redirect, init.signal instanceof AbortSignal], ['no-store', 'error', true]);
  }

  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch({}))), /not published yet \(404\)/);
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch({ 'plans.json': pair['plans.json'] }))), /plans\.json\.sig is not published yet/);
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch({ ...pair, 'plans.json': { status: 503 } }))), /plans\.json answered 503/);
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch({ ...pair, 'plans.json.sig': new Error('getaddrinfo ENOTFOUND') }))), /could not be fetched: getaddrinfo ENOTFOUND/);
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch({ ...pair, 'plans.json': { body: new Uint8Array(MAX_PLANS_BYTES + 1) } }))), /too large/);
  // A publish in progress: the new plans.json with the previous signature. Refused now, taken on a later round.
  const mixed = { 'plans.json': pair['plans.json'], 'plans.json.sig': { body: bytes(sigOf(bytes(TEXT))) } };
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch(mixed))), /does not verify/);
  // Signed by another key (someone pushed to the branch without the signing key).
  const forged = { 'plans.json': pair['plans.json'], 'plans.json.sig': { body: bytes(sigOf(bytes(next), newKey())) } };
  assert.match(reason(await fetchSignedPair(base, K.key, fakeFetch(forged))), /does not verify/);
});

test('PLANS_SIGNED_URL: default, off, or an https address', () => {
  assert.equal(signedPlansBase(undefined), SIGNED_PLANS_URL);
  assert.equal(signedPlansBase('  '), SIGNED_PLANS_URL);
  assert.match(SIGNED_PLANS_URL, /^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/signed-plans$/);
  assert.equal(signedPlansBase('off'), null);
  assert.equal(signedPlansBase('OFF'), null);
  assert.equal(signedPlansBase('http://plans.example.com/x'), null);
  assert.equal(signedPlansBase('https://plans.example.com/x?y=1'), null);
  assert.equal(signedPlansBase('https://plans.example.com/signed/'), 'https://plans.example.com/signed');
});

// The copy built into the image: config/plans.pub is the public half of the signing key, and config/plans.json.sig
// is optional. It goes stale whenever plans change (signing happens after the merge), and a stale one is never served.
test('config/plans.pub is the public key; the in-repo signature is served only when it verifies', { skip: existsSync(configFile('plans.pub')) ? false : 'config/plans.pub is absent: signing is not set up' }, () => {
  const key = planPublicKey(readFileSync(configFile('plans.pub'), 'utf8'));
  assert.ok(key, 'config/plans.pub must be the base64 of a raw 32-byte Ed25519 public key');
  const sigFile = configFile('plans.json.sig');
  const sig = existsSync(sigFile) ? readFileSync(sigFile, 'utf8') : null;
  const s = startState({ text: TEXT, sig, saved: null, key }, () => {});
  assert.equal(s.served.ok, true);
  const current = !!sig && checkSignedPair(bytes(TEXT), sig, key).ok;
  assert.deepEqual([s.verified, s.served.ok && s.served.sig], current ? [true, (sig as string).trim()] : [false, null]);
});

// scripts/sign-plans.mjs --out is what the Sign plans workflow runs on main. Here it runs with a throwaway key.
const SCRIPT = fileURLToPath(new URL('../scripts/sign-plans.mjs', import.meta.url));
function runSign(configDir: string, outDir: string, pem: string) {
  return spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT, '--config', configDir, '--out', outDir], {
    env: { ...process.env, PLANS_SIGNING_KEY: pem }, encoding: 'utf8',
  });
}
function configDir(plansText: string, pubText: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'plans-config-'));
  writeFileSync(path.join(dir, 'plans.json'), plansText);
  writeFileSync(path.join(dir, 'plans.pub'), pubText);
  return dir;
}

test('the signing script writes a pair that verifies, and signs nothing it should not', () => {
  const out = mkdtempSync(path.join(tmpdir(), 'plans-out-'));
  const run = runSign(configDir(TEXT, K.pubText), out, K.pem);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!`${run.stdout}${run.stderr}`.includes('PRIVATE KEY'), 'the key is never printed');
  const plans = readFileSync(path.join(out, 'plans.json'));
  assert.ok(plans.equals(bytes(TEXT)), 'the published plans.json is the exact file that was signed');
  const c = checkSignedPair(plans, readFileSync(path.join(out, 'plans.json.sig'), 'utf8'), K.key);
  assert.equal(c.ok, true, reason(c));

  // A file the validator refuses is not signed.
  const invalid = JSON.parse(TEXT);
  invalid.plans.trackCarrier.hosts = ['github.com'];
  const out2 = mkdtempSync(path.join(tmpdir(), 'plans-out-'));
  const bad = runSign(configDir(JSON.stringify(invalid), K.pubText), out2, K.pem);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /not valid, not signed/);
  assert.equal(existsSync(path.join(out2, 'plans.json.sig')), false);

  // A key that is not the one in plans.pub signs nothing.
  const out3 = mkdtempSync(path.join(tmpdir(), 'plans-out-'));
  const wrong = runSign(configDir(TEXT, K.pubText), out3, newKey().pem);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /does not match plans\.pub/);
  assert.equal(existsSync(path.join(out3, 'plans.json.sig')), false);
});
