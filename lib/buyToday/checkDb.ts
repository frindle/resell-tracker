// Database side of check.ts: hands the extension the pages to open and keeps what they said. The checks are shared by everyone on
// this app: a public product page says the same to all, and nothing here names a person.
import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { AMAZON_EXTENSION_TARGET } from '@/lib/amazonSync';
import { trackingUserId } from '@/lib/amazonTracking';
import { parseState } from '@/lib/amazonVisitPlan';
import { pauseAutoVisits } from '@/lib/amazonVisitQueue';
import { asinFromUrl } from '@/lib/asinPrices';
import { RUN_PLAN, supportsTrackCarrierPlan } from '@/lib/carrierPlan';
import { loadNegotiation } from '@/lib/extensionNegotiationDb';
import { withKeyedLock } from '@/lib/keyedLock';
import { currentPlans } from '@/lib/stepPlanLoaded';
import { freshCheck, FRESH_MS, PRODUCT_PLAN_MARK, productPayload, type Check, type Checks } from './check.ts';

const KEY = 'buy_today_checks';
const MAX_WAITING = 12;
/** A check not back by now is not waited for: the browser is closed. */
const WAIT_MS = 30 * 60_000;
const mine = { type: RUN_PLAN, payload: { contains: PRODUCT_PLAN_MARK } };

export async function loadChecks(): Promise<Checks> {
  try { return (JSON.parse((await getSetting(null, KEY))?.value ?? '{}') as Checks | null) ?? {}; } catch { return {}; }
}

export const saveCheck = (asin: string, check: Check): Promise<void> => withKeyedLock(KEY, async () => {
  const kept = Object.entries(await loadChecks()).filter(([, c]) => check.at - c.at < FRESH_MS);
  await upsertSetting(null, KEY, JSON.stringify({ ...Object.fromEntries(kept), [asin]: check }));
});

/** Pages still being checked. */
export const checkingCount = (now: Date): Promise<number> =>
  prisma.extensionCommand.count({ where: { ...mine, status: { in: ['pending', 'running'] }, createdAt: { gte: new Date(now.getTime() - WAIT_MS) } } });

/** Asks the extension to open the Amazon pages among `urls` that nobody asked for in the last hour. Only the person whose browser runs the extension can. */
export const queueChecks = (uid: number, urls: string[], now = new Date()): Promise<void> => withKeyedLock(`${KEY}:queue`, async () => {
  if (uid !== trackingUserId() || parseState((await getSetting(uid, 'amazon_visit_state'))?.value).pausedAt) return;
  // productCheck needs what trackCarrier needs: interpreter 3, pause and pageWindow, and the plan file served now.
  const served = currentPlans();
  if (!supportsTrackCarrierPlan(await loadNegotiation().catch(() => null), served.ok ? served.etag : null, now)) return;
  const since = new Date(now.getTime() - FRESH_MS);
  await prisma.extensionCommand.deleteMany({ where: { ...mine, status: 'pending', createdAt: { lt: since } } });
  const [checks, asked, waiting] = await Promise.all([
    loadChecks(), prisma.extensionCommand.findMany({ where: { ...mine, createdAt: { gte: since } }, select: { payload: true } }), checkingCount(now),
  ]);
  const seen = new Set(asked.map(c => c.payload));
  const due = [...new Set(urls.filter(u => !freshCheck(checks, u, now)).map(asinFromUrl))].filter(a => a !== null).map(productPayload).filter(p => !seen.has(p));
  for (const payload of due.slice(0, Math.max(0, MAX_WAITING - waiting))) {
    await prisma.extensionCommand.create({ data: { type: RUN_PLAN, targetBrowser: AMAZON_EXTENSION_TARGET, payload } });
  }
});

/** Amazon asked for a sign-in or a robot check: open no more pages by ourselves until the next Sync click. */
export async function stopChecks(): Promise<void> {
  await prisma.extensionCommand.deleteMany({ where: { ...mine, status: 'pending' } });
  await pauseAutoVisits(trackingUserId());
}
