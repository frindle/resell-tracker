import { prisma, getSetting, upsertSetting } from '@/lib/db';
import { sendPushover, checkPushoverKeys } from '@/lib/pushover';
import { gated } from '@/lib/primaryFlag';
import { withKeyedLock } from '@/lib/keyedLock';
import { la } from '@/lib/laDay';
import { loadMoneyMissing, type MoneyLoad } from '@/lib/moneyMissingDb';
import { closureFor, type MoneyItem } from '@/lib/moneyMissing';
import { planMoneyMessages, moneyDigestLines, mondayOf, isUrgent, inSendHours, type MoneyMessage } from '@/lib/moneyAlertPlan';
import { pushoverSetup, recordCheck } from '@/lib/alertHealth';

// Hourly, for every user: work out the money missing list, tell the user what is new, and write down that the check ran.
// Items are remembered in MoneyAlertItem only after a channel accepted the message, so a failed send is tried again at the next
// tick and a restart repeats nothing. (A crash between Pushover's answer and the write can repeat one message; losing one is worse.)
// When Pushover does not work, the owner's daily email carries the count instead (moneyFallback, lib/digestRunner.ts).

const TICK_MS = 60 * 60 * 1000;
const BOOT_DELAY_MS = 4 * 60 * 1000;
const PROBE_MS = 24 * 60 * 60 * 1000;
const FIRST_KEY = 'money_alert_first_sent';
const SENT_KEY = 'money_alert_sent_on';
const WEEK_KEY = 'money_alert_week';
const CHUNK = 500;

type Row = { id: number; itemKey: string; reason: string; amountCents: number | null; toldAt: Date | null; toldVia: string | null; urgentToldAt: Date | null; closedAs: string | null; closedAmountCents: number | null };

const chunks = <T>(list: readonly T[]) => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

async function loadRows(userId: number): Promise<Map<string, Row>> {
  return new Map((await prisma.moneyAlertItem.findMany({ where: { userId } })).map(r => [r.itemKey, r]));
}

/** The items still open for the user, i.e. without the ones they settled or wrote off. */
export async function openMoney(userId: number, now = new Date()): Promise<MoneyLoad & { closed: { item: MoneyItem; as: string }[] }> {
  const [load, rows] = await Promise.all([loadMoneyMissing(userId, now), loadRows(userId)]);
  const closed: { item: MoneyItem; as: string }[] = [], items: MoneyItem[] = [];
  for (const item of load.items) { const c = closureFor(item, rows); if (c) closed.push({ item, as: c.closedAs! }); else items.push(item); }
  return { items, failed: load.failed, closed };
}

/** Rows for items seen for the first time; the latest amount on the others; a closed item that grew past what was closed is open and untold again. */
async function remember(userId: number, items: readonly MoneyItem[], rows: Map<string, Row>, now: Date): Promise<Map<string, Row>> {
  const missing = items.filter(i => !rows.has(i.key));
  for (const c of chunks(missing)) await prisma.moneyAlertItem.createMany({ data: c.map(i => ({ userId, itemKey: i.key, reason: i.reason, amountCents: i.amountCents, firstSeenAt: now })) });
  for (const i of items) {
    const r = rows.get(i.key);
    if (!r) continue;
    const reopened = r.closedAs != null; // `items` are open ones, so its closure no longer covers it
    if (!reopened && r.reason === i.reason && r.amountCents === i.amountCents) continue;
    await prisma.moneyAlertItem.update({ where: { id: r.id }, data: { reason: i.reason, amountCents: i.amountCents, ...(reopened ? { closedAs: null, closedAt: null, closedAmountCents: null, toldAt: null, toldVia: null, urgentToldAt: null } : {}) } });
  }
  return loadRows(userId);
}

async function markTold(userId: number, keys: readonly string[], via: 'pushover' | 'digest', urgent: boolean, now: Date) {
  for (const c of chunks(keys)) {
    await prisma.moneyAlertItem.updateMany({ where: { userId, itemKey: { in: [...c] }, toldAt: null }, data: { toldAt: now, toldVia: via } });
    if (urgent) await prisma.moneyAlertItem.updateMany({ where: { userId, itemKey: { in: [...c] } }, data: { urgentToldAt: now } });
  }
}

/** Pushover's keys when it works right now. A channel that failed last time, or was not used for a day, is asked first. */
export async function workingPushover(userId: number, now: Date): Promise<{ key: string; token: string } | null> {
  const { creds } = await pushoverSetup(userId);
  if (!creds) return null;
  const rec = await prisma.alertChannel.findUnique({ where: { userId_channel: { userId, channel: 'pushover' } } });
  if (rec?.lastSuccessAt && !rec.failingSince && now.getTime() - rec.lastSuccessAt.getTime() < PROBE_MS) return creds;
  try { await checkPushoverKeys(creds.key, creds.token); return creds; } catch (e) {
    console.warn('[money-alerts] user %d: Pushover does not work: %s', userId, String(e).slice(0, 160));
    return null;
  }
}

async function runForUser(userId: number, now: Date): Promise<number> {
  const load = await openMoney(userId, now);
  const rows = await remember(userId, load.items, await loadRows(userId), now);
  // The check itself is done; whether the message gets through is the channel's own line (lib/alertHealth.ts).
  await recordCheck(userId, 'money', load.failed.length ? `could not read: ${load.failed.join(', ')}` : null, now);
  const creds = await workingPushover(userId, now);
  if (!creds) return 0;
  let sent = 0;
  try {
    const [first, sentOn, weekOf] = await Promise.all([getSetting(userId, FIRST_KEY), getSetting(userId, SENT_KEY), getSetting(userId, WEEK_KEY)]);
    const plan = planMoneyMessages({ items: load.items, told: rows, firstDone: !!first?.value, sentOn: sentOn?.value ?? null, weekOf: weekOf?.value ?? null, now });
    const today = la(now).day;
    const send = async (m: MoneyMessage) => { await sendPushover(creds.key, creds.token, m.text, m.title, { priority: m.priority }); sent++; };
    if (plan.urgent) { await send(plan.urgent); await markTold(userId, plan.urgent.keys, 'pushover', true, now); }
    if (plan.fresh) {
      await send(plan.fresh);
      await markTold(userId, plan.fresh.keys, 'pushover', false, now);
      await upsertSetting(userId, SENT_KEY, today);
      if (!first?.value) { await upsertSetting(userId, FIRST_KEY, today); await upsertSetting(userId, WEEK_KEY, mondayOf(now)); }
    }
    if (plan.weekly) { await send(plan.weekly); await upsertSetting(userId, WEEK_KEY, mondayOf(now)); }
    // Nothing owed at the first look: what turns up later is new, not a backlog.
    if (!first?.value && !load.items.length && !load.failed.length && inSendHours(now)) { await upsertSetting(userId, FIRST_KEY, today); await upsertSetting(userId, WEEK_KEY, mondayOf(now)); }
  } catch (e) {
    console.warn('[money-alerts] user %d: not sent, tried again next hour: %s', userId, String(e).slice(0, 160)); // nothing after the failure was marked as told
  }
  return sent;
}

export async function runMoneyAlerts(now: Date = new Date()): Promise<void> {
  const users = await prisma.user.findMany({ select: { id: true } });
  for (const { id } of users) {
    try {
      const sent = await withKeyedLock(`money-alerts:${id}`, () => runForUser(id, now));
      if (sent) console.log(`[money-alerts] user ${id}: sent ${sent} message(s)`);
    } catch (e) {
      console.error('[money-alerts] user %d failed: %s', id, String(e).slice(0, 200));
      await recordCheck(id, 'money', String(e), now).catch(() => {});
    }
  }
}

/**
 * The daily email's part while Pushover does not work: the lines for LA day `day`, and what to mark once that day was posted.
 * The email for a day is posted again every hour, so items it already told keep counting for that day.
 */
export async function moneyFallback(ownerId: number, day: string, now: Date): Promise<{ lines: string[]; keys: string[]; urgentKeys: string[] }> {
  const none = { lines: [], keys: [], urgentKeys: [] };
  const [{ setup }, rec] = await Promise.all([pushoverSetup(ownerId), prisma.alertChannel.findUnique({ where: { userId_channel: { userId: ownerId, channel: 'pushover' } } })]);
  const down = setup !== 'ready' || rec?.failingSince != null;
  const rows = await loadRows(ownerId);
  const toldThatDay = (r: Row | undefined) => r?.toldVia === 'digest' && r.toldAt != null && la(r.toldAt).day === day;
  if (!down && ![...rows.values()].some(toldThatDay)) return none;
  const { items } = await openMoney(ownerId, now);
  const pending = down && la(now).day === day ? items.filter(i => { const r = rows.get(i.key); return !r?.toldAt || (isUrgent(i, now) && !r.urgentToldAt); }) : [];
  const pendingKeys = new Set(pending.map(i => i.key));
  const fresh = items.filter(i => pendingKeys.has(i.key) || toldThatDay(rows.get(i.key)));
  return { lines: moneyDigestLines(down ? items : [], fresh, day, now), keys: pending.map(i => i.key), urgentKeys: pending.filter(i => isUrgent(i, now)).map(i => i.key) };
}

/** The email with these items was accepted: they are told. */
export async function moneyFallbackSent(ownerId: number, keys: readonly string[], urgentKeys: readonly string[], now: Date): Promise<void> {
  if (!keys.length) return;
  await withKeyedLock(`money-alerts:${ownerId}`, async () => {
    await remember(ownerId, (await openMoney(ownerId, now)).items, await loadRows(ownerId), now);
    await markTold(ownerId, keys, 'digest', false, now);
    await markTold(ownerId, urgentKeys, 'digest', true, now);
    if (!(await getSetting(ownerId, FIRST_KEY))?.value) { await upsertSetting(ownerId, FIRST_KEY, la(now).day); await upsertSetting(ownerId, WEEK_KEY, mondayOf(now)); }
  });
}

export type CloseAs = 'settled' | 'written_off';

/** Close items on the user's own list. Keys that are not on it (another user's, or paid since) are ignored. Returns how many were closed. */
export async function closeMoney(userId: number, keys: readonly string[], as: CloseAs, now = new Date()): Promise<number> {
  return withKeyedLock(`money-alerts:${userId}`, async () => {
    const want = new Set(keys);
    const mine = (await openMoney(userId, now)).items.filter(i => want.has(i.key));
    for (const i of mine) {
      const data = { reason: i.reason, amountCents: i.amountCents, closedAs: as, closedAt: now, closedAmountCents: i.amountCents };
      await prisma.moneyAlertItem.upsert({ where: { userId_itemKey: { userId, itemKey: i.key } }, create: { userId, itemKey: i.key, ...data }, update: data });
    }
    return mine.length;
  });
}

/** Put closed items back on the list. They were told before, so no new message goes out for them. */
export async function reopenMoney(userId: number, keys: readonly string[]): Promise<number> {
  return withKeyedLock(`money-alerts:${userId}`, async () => {
    // Either key of an order may hold the closure (closureFor).
    const all = keys.flatMap(k => { const m = /^(order:\d+):(unpaid|short)$/.exec(k); return m ? [`${m[1]}:unpaid`, `${m[1]}:short`] : [k]; });
    let n = 0;
    for (const c of chunks(all)) n += (await prisma.moneyAlertItem.updateMany({ where: { userId, itemKey: { in: [...c] }, closedAs: { not: null } }, data: { closedAs: null, closedAt: null, closedAmountCents: null } })).count;
    return n;
  });
}

export function startMoneyAlerts(): void {
  const run = gated('money-alerts', () => runMoneyAlerts().catch(e => console.error('[money-alerts] run failed:', String(e).slice(0, 200))));
  setTimeout(() => { void run(); }, BOOT_DELAY_MS);
  setInterval(() => { void run(); }, TICK_MS);
}
