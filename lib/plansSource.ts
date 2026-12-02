// Signed plans: where the served plan file comes from, and the checks a copy must pass before it is served.
//
// Plans are signed on merge. The `Sign plans` workflow signs main's config/plans.json and publishes plans.json
// and plans.json.sig together on the `signed-plans` branch. The running tracker fetches that pair every few
// minutes, verifies the signature against config/plans.pub, validates the file, and only then serves it. So a
// merchant change needs no manual signing and no deploy. A copy that is missing, unsigned, tampered with, invalid
// or older than what is served is logged and ignored, never served.
//
// This file is pure (no file system, no global state) so the node tests cover it. lib/stepPlanLoaded.ts wires it
// to the image's files, the data volume and the timer.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { loadPlans, type LoadedPlans } from './stepPlan.ts';

/** Where the signed pair is published: the raw files of the bot-owned `signed-plans` branch. */
export const SIGNED_PLANS_URL = 'https://raw.githubusercontent.com/frindle/resell-tracker/signed-plans';
export const PLANS_REFRESH_MS = 5 * 60_000;
export const MAX_PLANS_BYTES = 512 * 1024;
export const MAX_SIG_BYTES = 1024;

export type SignedPlans = Extract<LoadedPlans, { ok: true }> & { sig: string };
export type PairCheck = { ok: true; plans: SignedPlans } | { ok: false; reason: string };

/** The key in config/plans.pub (base64 of the raw 32-byte Ed25519 public key), or null when the text is not one. */
export function planPublicKey(pubText: string | null | undefined): KeyObject | null {
  const b64 = (pubText ?? '').trim();
  const raw = Buffer.from(b64, 'base64');
  if (raw.length !== 32 || raw.toString('base64') !== b64) return null;
  try { return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }); } catch { return null; }
}

/**
 * Checks one plans.json / plans.json.sig pair: size, signature over the exact bytes, UTF-8 (the extension verifies
 * the text it is sent, so the bytes must survive the round trip), then the plan validator. Never throws.
 */
export function checkSignedPair(plansBytes: Uint8Array, sigText: string, key: KeyObject): PairCheck {
  if (plansBytes.length === 0 || plansBytes.length > MAX_PLANS_BYTES) return { ok: false, reason: 'plans.json is empty or too large' };
  if (sigText.length > MAX_SIG_BYTES) return { ok: false, reason: 'plans.json.sig is too large' };
  const sig = sigText.trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig)) return { ok: false, reason: 'plans.json.sig is not an Ed25519 signature' };
  const bytes = Buffer.from(plansBytes.buffer, plansBytes.byteOffset, plansBytes.length);
  let good = false;
  try { good = verify(null, bytes, key, Buffer.from(sig, 'base64')); } catch { good = false; }
  if (!good) return { ok: false, reason: 'the signature does not verify' };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return { ok: false, reason: 'plans.json is not UTF-8 text' };
  const loaded = loadPlans(text, sig, () => {});
  if (!loaded.ok) return { ok: false, reason: `plans.json is signed but not valid: ${loaded.error}` };
  return { ok: true, plans: loaded as SignedPlans };
}

// ---- the copy kept on the data volume ----

/** The pair as one file, so a restart never reads half of an update. */
export function encodeSaved(p: SignedPlans): string {
  return JSON.stringify({ plans: p.text, sig: p.sig });
}

/** Reads a saved pair back. It is checked again in full: the data volume is not trusted more than the network. */
export function decodeSaved(saved: string, key: KeyObject): PairCheck {
  let o: unknown;
  try { o = JSON.parse(saved); } catch { return { ok: false, reason: 'the saved copy is not JSON' }; }
  const r = o as { plans?: unknown; sig?: unknown } | null;
  if (!r || typeof r.plans !== 'string' || typeof r.sig !== 'string') return { ok: false, reason: 'the saved copy is not a plans and sig pair' };
  return checkSignedPair(Buffer.from(r.plans, 'utf8'), r.sig, key);
}

// ---- what is served ----

export type PlansSource = 'image' | 'saved' | 'github';
/** `verified`: the served file carries a signature that verified here. Only such a file sets the version floor. */
export interface PlansState { served: LoadedPlans; verified: boolean; source: PlansSource }

export type Decision = 'take' | 'same' | 'older' | 'conflict';

/**
 * Whether a verified pair replaces what is served. Versions only go up, so replaying an older signed pair
 * does nothing. An unsigned or invalid served file gives way to any verified pair, because extensions ignore
 * an unsigned file anyway.
 */
export function decide(state: PlansState, next: SignedPlans): Decision {
  const cur = state.served;
  if (!cur.ok || !state.verified) return 'take';
  if (cur.etag === next.etag) return 'same';
  if (next.file.version > cur.file.version) return 'take';
  return next.file.version < cur.file.version ? 'older' : 'conflict';
}

export interface StartInput {
  /** config/plans.json from the image, exact text. */
  text: string | null;
  /** config/plans.json.sig from the image. It goes stale when plans change, because signing happens after the merge. */
  sig: string | null;
  /** The pair saved on the data volume by an earlier fetch. */
  saved: string | null;
  /** From config/plans.pub. Null (signing is not set up) keeps the old behaviour: serve the image's files as they are. */
  key: KeyObject | null;
}

/**
 * What to serve at startup, before any fetch: the verified copy with the highest version among the image's own
 * pair and the saved pair. With no verified copy the image's file is served unsigned (sig null), which
 * extensions ignore while they keep their cache.
 */
export function startState(input: StartInput, log: (msg: string) => void = console.error): PlansState {
  const { text, sig, saved, key } = input;
  if (!key) {
    if (text === null) {
      log('[plans] config/plans.json is missing, serving 500');
      return { served: { ok: false, error: 'plans.json missing' }, verified: false, source: 'image' };
    }
    return { served: loadPlans(text, sig, log), verified: false, source: 'image' };
  }
  let best: PlansState | null = null;
  if (text !== null && sig && sig.trim()) {
    const c = checkSignedPair(Buffer.from(text, 'utf8'), sig, key);
    if (c.ok) best = { served: c.plans, verified: true, source: 'image' };
  }
  if (saved !== null) {
    const c = decodeSaved(saved, key);
    if (!c.ok) log(`[plans] the saved signed copy is ignored: ${c.reason}`);
    else if (!best || decide(best, c.plans) === 'take') best = { served: c.plans, verified: true, source: 'saved' };
  }
  if (best) return best;
  if (text === null) {
    log('[plans] config/plans.json is missing, serving 500');
    return { served: { ok: false, error: 'plans.json missing' }, verified: false, source: 'image' };
  }
  log('[plans] no signed copy yet: serving the image\'s plans.json unsigned (extensions keep their cache) until one is fetched');
  return { served: loadPlans(text, null, log), verified: false, source: 'image' };
}

// ---- the fetch ----

export interface FetchedBody { ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }
export type FetchLike = (url: string, init: { cache: 'no-store'; redirect: 'error'; signal: AbortSignal }) => Promise<FetchedBody>;

/** PLANS_SIGNED_URL: unset is the default address, `off` turns fetching off, anything else must be an https address. */
export function signedPlansBase(env: string | undefined): string | null {
  const v = (env ?? '').trim();
  if (!v) return SIGNED_PLANS_URL;
  if (v.toLowerCase() === 'off' || !/^https:\/\/[^\s?#]+$/.test(v)) return null;
  return v.replace(/\/+$/, '');
}

async function fetchBytes(url: string, max: number, fetchFn: FetchLike, timeoutMs: number): Promise<{ bytes: Uint8Array } | { error: string }> {
  const name = url.slice(url.lastIndexOf('/') + 1);
  try {
    const res = await fetchFn(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return { error: `${name} is not published yet (404)` };
    if (!res.ok) return { error: `${name} answered ${res.status}` };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > max) return { error: `${name} is too large` };
    return { bytes };
  } catch (e) {
    return { error: `${name} could not be fetched: ${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
}

/**
 * Fetches and checks the published pair. Never throws. The two files are cached separately by the host, so for a
 * few minutes after a publish the pair can be mixed: it then fails the signature and the next round picks it up.
 */
export async function fetchSignedPair(base: string, key: KeyObject, fetchFn: FetchLike = fetch as unknown as FetchLike, timeoutMs = 15_000): Promise<PairCheck> {
  const [plans, sig] = await Promise.all([
    fetchBytes(`${base}/plans.json`, MAX_PLANS_BYTES, fetchFn, timeoutMs),
    fetchBytes(`${base}/plans.json.sig`, MAX_SIG_BYTES, fetchFn, timeoutMs),
  ]);
  if ('error' in plans) return { ok: false, reason: plans.error };
  if ('error' in sig) return { ok: false, reason: sig.error };
  return checkSignedPair(plans.bytes, Buffer.from(sig.bytes).toString('latin1'), key);
}

/** One refresh round: the new state when the fetched pair is taken, and one line to log (null when nothing changed). */
export function applyFetched(state: PlansState, check: PairCheck): { state: PlansState; taken: boolean; note: string | null } {
  if (!check.ok) return { state, taken: false, note: `[plans] signed copy ignored: ${check.reason}` };
  const d = decide(state, check.plans);
  if (d === 'same') return { state, taken: false, note: null };
  if (d === 'take') {
    return { state: { served: check.plans, verified: true, source: 'github' }, taken: true, note: `[plans] serving signed plans version ${check.plans.file.version}` };
  }
  const cur = state.served.ok ? state.served.file.version : 0;
  return {
    state, taken: false,
    note: d === 'older'
      ? `[plans] signed copy ignored: version ${check.plans.file.version} is older than the served version ${cur}`
      : `[plans] signed copy ignored: version ${cur} was published with different content (the version must go up)`,
  };
}
