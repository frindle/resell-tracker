// Loads what the alert planner needs, and remembers what was told. The plan runs inside the sync lock (no lock, no network);
// the send runs after the lock is released [R2].
import { getSetting, upsertSetting } from '../db';
import { recordCheck } from '../alertHealth';
import { sendPushover } from '../pushover';
import { workingPushover } from '../moneyAlerts';
import { la } from '../laDay.ts';
import { budgetAccess } from './access.ts';
import { codeOf } from './api.ts';
import { diffDays } from './dates.ts';
import { getPrefs } from './prefs.ts';
import { loadSlices } from './load.ts';
import { getMonthPayload } from './monthService.ts';
import { getBills } from './billsService.ts';
import { getForecast } from './forecastService.ts';
import { planBudgetAlerts, pruneTold, unusualCharges } from './alertsPlan.ts';
import type { AlertMessage } from './types.ts';

const TOLD = 'budget.told', ARMED = 'budget.alertsArmed', SENT_ON = 'budget.alertSentOn';

async function readTold(userId: number): Promise<Record<string, string>> {
  try {
    const v: unknown = JSON.parse((await getSetting(userId, TOLD))?.value ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch { return {}; }
}

const writeTold = (userId: number, told: Record<string, string>, keys: string[], today: string) =>
  upsertSetting(userId, TOLD, JSON.stringify(pruneTold({ ...told, ...Object.fromEntries(keys.map(k => [k, today])) }, today)));

export async function planBudgetAlertsRun(userId: number, now: Date): Promise<AlertMessage | null> {
  const today = la(now).day;
  const month = today.slice(0, 7);
  const prefs = await getPrefs(userId);
  const [told, armed, sentOn, payload] = await Promise.all([
    readTold(userId), getSetting(userId, ARMED), getSetting(userId, SENT_ON), getMonthPayload(userId, month, today),
  ]);

  const over = payload.categories.flatMap(c => (c.availableCents == null ? [] : [{ categoryId: c.id, spentCents: c.spentCents, availableCents: c.availableCents }]));

  let unusual: { txnId: number; amountCents: number; medianCents: number }[] = [];
  if (prefs.alerts.unusual) {
    const { slices, categories } = await loadSlices(userId, { history: true });
    unusual = unusualCharges(slices, new Set(categories.filter(c => c.kind === 'spending').map(c => c.id)), today);
  }

  // Optional loads: a failure here must not lose the over and near alerts.
  let priceRises: { key: string; toCents: number }[] = [];
  if (prefs.alerts.priceRise) {
    try {
      // amounts are negative for outflows, so a rise has toCents below fromCents
      priceRises = (await getBills(userId, today)).bills.flatMap(b => (b.dir === 'out' && b.priceChange && b.priceChange.toCents < b.priceChange.fromCents && diffDays(b.lastDate, today) <= 14 ? [{ key: b.key, toCents: b.priceChange.toCents }] : []));
    } catch (e) { console.warn('[budget] price-rise check skipped', codeOf(e)); }
  }

  let billShort: { key: string; dueDate: string }[] = [];
  if (prefs.alerts.billShort) {
    try {
      const f = await getForecast(userId, 30, today);
      const below = f.firstBelowZero;
      if (below && diffDays(today, below) <= 14) {
        billShort = f.billsDue.filter(b => b.amountCents < 0 && b.date <= below && diffDays(b.date, below) <= 3).map(b => ({ key: b.key, dueDate: b.date }));
      }
    } catch (e) { console.warn('[budget] bill-short check skipped', codeOf(e)); }
  }

  const { message, seed } = planBudgetAlerts({
    now, prefs, month, over, unusual, priceRises, billShort, told, sentOn: sentOn?.value ?? null, armed: armed?.value === 'true',
  });
  if (armed?.value !== 'true') {
    await writeTold(userId, told, seed, today);
    await upsertSetting(userId, ARMED, 'true');
  }
  await recordCheck(userId, 'budget', null, now);
  return message;
}

/** Sends one message; marks its keys told only after Pushover accepted it. Never throws. */
export async function sendBudgetAlert(userId: number, m: AlertMessage, now: Date): Promise<void> {
  try {
    const creds = await workingPushover(userId, now);
    if (!creds) return;
    await sendPushover(creds.key, creds.token, m.text, m.title);
    const today = la(now).day;
    await writeTold(userId, await readTold(userId), m.keys, today);
    await upsertSetting(userId, SENT_ON, today);
  } catch (e) {
    console.warn('[budget] alert not sent, tried again next sync', codeOf(e)); // nothing was marked told
  }
}

export async function budgetOverCount(userId: number, now = new Date()): Promise<number | undefined> {
  try {
    if (!(await budgetAccess(userId))) return undefined; // the digest must not seed a budget for someone without one
    const today = la(now).day;
    const { categories } = await getMonthPayload(userId, today.slice(0, 7), today);
    return categories.filter(c => c.availableCents != null && c.spentCents > c.availableCents).length;
  } catch { return undefined; }
}
