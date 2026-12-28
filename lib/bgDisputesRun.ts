import { getSetting, upsertSetting } from '@/lib/db';
import { fieldNames, mergeDisputes, parseBgDisputes, replyShape, type StoredDispute } from '@/lib/bgDisputes';
import { sendPushover } from '@/lib/pushover';

const KEY = 'bg_disputes';

export async function loadDisputes(userId: number): Promise<Record<string, StoredDispute>> {
  const row = await getSetting(userId, KEY);
  return row?.value ? JSON.parse(row.value) : {};
}

/** Stores each dispute's status and sends one alert per change. A push that fails, or has no keys yet, is tried again on the next sync. */
export async function syncBgDisputes(userId: number, raw: unknown, orderIdOf: (receiptId: string) => number | null): Promise<void> {
  const { disputes, rows } = parseBgDisputes(raw);
  if (disputes.length < rows) console.warn(`[bg/disputes] user ${userId}: read ${disputes.length} of ${rows}: ${replyShape(raw)}`);
  const orderOf = new Map(disputes.flatMap(d => { const id = orderIdOf(d.receiptId); return id == null ? [] : [[d.receiptId, id] as const]; }));
  // Log the key names (never values) once per shape change, so the undocumented date and amount fields can be learned.
  const names = fieldNames(raw), shape = await getSetting(userId, 'bg_disputes_shape');
  if (names && shape?.value !== names) { console.log(`[bg/disputes] fields: ${names}`); await upsertSetting(userId, 'bg_disputes_shape', names); }
  const { next, changed } = mergeDisputes(await loadDisputes(userId), disputes, orderOf);
  // Disputes whose receipt maps to no order are kept in the stored set but shown nowhere; the count is the only trace.
  const orderless = Object.values(next).filter(d => d.orderId == null).length;
  if (orderless) console.log(`[bg/disputes] user ${userId}: ${orderless} dispute(s) with no known order`);
  await upsertSetting(userId, KEY, JSON.stringify(next));
  if (!changed.length) return;
  const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
  if (!key?.value || !token?.value) return;
  for (const id of changed) {
    const d = next[id];
    try {
      await sendPushover(key.value, token.value, `${d.orderId ? `Order ${d.orderId}: your` : 'Your'} price dispute is now ${d.status}.`, 'BuyingGroup dispute');
      d.told = d.status;
    } catch (e) { console.error('[bg/disputes] pushover failed:', String(e).slice(0, 160)); }
  }
  await upsertSetting(userId, KEY, JSON.stringify(next));
}
