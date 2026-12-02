// The plans the tracker serves, and the timer that keeps them current (lib/plansSource.ts has the rules).
//
// Startup: the verified copy with the highest version among the image's config/plans.json(.sig) and the pair
// saved on the data volume. Then, every few minutes, the signed pair published on the `signed-plans` branch is
// fetched, checked against config/plans.pub and, when newer, served and saved. Without config/plans.pub the
// image's files are served as they are and nothing is fetched. The files are read as exact text (the signature
// covers the exact bytes, so this is not a JSON import); next.config.ts traces them into the standalone build.
//
// The state hangs off globalThis: instrumentation and the routes can load this module separately, and they
// must see the same plans. Not covered by the node tests (they use lib/plansSource.ts directly).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { KeyObject } from 'node:crypto';
import path from 'node:path';
import type { LoadedPlans } from '@/lib/stepPlan';
import {
  PLANS_REFRESH_MS, applyFetched, encodeSaved, fetchSignedPair, planPublicKey, signedPlansBase, startState,
  type PlansState, type SignedPlans,
} from '@/lib/plansSource';

interface Live { state: PlansState; key: KeyObject | null; lastNote: string | null; timer: ReturnType<typeof setInterval> | null; busy: boolean }
const g = globalThis as typeof globalThis & { __signedPlans?: Live };

function readOptional(file: string): string | null {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
}
const imageFile = (name: string) => path.join(process.cwd(), 'config', name);
const savedFile = () => path.join(process.env.DATA_DIR || '/data', 'plans', 'signed-plans.json');

function live(): Live {
  if (g.__signedPlans) return g.__signedPlans;
  const pub = readOptional(imageFile('plans.pub'));
  const key = planPublicKey(pub);
  if (pub !== null && !key) console.error('[plans] config/plans.pub is not an Ed25519 public key: signatures cannot be checked');
  const state = startState({
    text: readOptional(imageFile('plans.json')),
    sig: readOptional(imageFile('plans.json.sig')),
    saved: key ? readOptional(savedFile()) : null,
    key,
  });
  g.__signedPlans = { state, key, lastNote: null, timer: null, busy: false };
  return g.__signedPlans;
}

/** The plan file to serve now. Read it per request: it changes when a newer signed copy arrives. */
export function currentPlans(): LoadedPlans {
  return live().state.served;
}

/** Writes the pair as one file, by rename, so a restart never reads half of it. A failed save only costs a refetch. */
function save(p: SignedPlans): void {
  const file = savedFile();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, encodeSaved(p));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.error('[plans] signed copy not saved to the data volume:', String((e as Error)?.message ?? e).slice(0, 120));
  }
}

async function refresh(l: Live, base: string): Promise<void> {
  if (l.busy || !l.key) return;
  l.busy = true;
  try {
    const out = applyFetched(l.state, await fetchSignedPair(base, l.key));
    l.state = out.state;
    if (out.taken && out.state.served.ok) save(out.state.served as SignedPlans);
    // One line per change of outcome: a tracker that cannot reach GitHub must not log every five minutes.
    if (out.note !== l.lastNote) {
      if (out.note) (out.taken ? console.log : console.error)(out.note);
      l.lastNote = out.note;
    }
  } finally {
    l.busy = false;
  }
}

/** Called once from instrumentation.ts: fetch now, then on a timer. Safe to call again. */
export function startPlansRefresh(): void {
  const l = live();
  if (l.timer || !l.key) return;
  const base = signedPlansBase(process.env.PLANS_SIGNED_URL);
  if (!base) {
    console.log('[plans] fetching signed plans is off (PLANS_SIGNED_URL)');
    return;
  }
  const run = () => { void refresh(l, base).catch(e => console.error('[plans] refresh failed:', String(e).slice(0, 120))); };
  run();
  l.timer = setInterval(run, PLANS_REFRESH_MS);
  (l.timer as { unref?: () => void }).unref?.();
}
