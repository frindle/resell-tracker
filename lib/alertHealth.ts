import { prisma, getSetting } from '@/lib/db';
import { getOwnerUserId } from '@/lib/owner';
import { shouldRunBackground } from '@/lib/primaryFlag';
import { alertBanner, channelHealth, checkHealth, type Banner, type ChannelHealth, type ChannelName, type ChannelSetup, type CheckHealth } from '@/lib/alertHealthCore';

// The database side of the alert health lines (Settings) and the banner. Every send writes its result here, so "nothing arrived"
// is something the app can say by itself.

/** Checks that are not one user's own are stored under this id. */
export const WHOLE_APP = 0;

export async function recordChannel(userId: number, channel: ChannelName, error: string | null, now = new Date()): Promise<void> {
  const where = { userId_channel: { userId, channel } };
  if (error == null) {
    const data = { lastSuccessAt: now, failingSince: null, lastError: null };
    await prisma.alertChannel.upsert({ where, create: { userId, channel, ...data }, update: data });
    return;
  }
  const lastError = error.slice(0, 200);
  await prisma.alertChannel.upsert({ where, create: { userId, channel, lastFailureAt: now, failingSince: now, lastError }, update: { lastFailureAt: now, lastError } });
  await prisma.alertChannel.updateMany({ where: { userId, channel, failingSince: null }, data: { failingSince: now } });
}

/** Write a Pushover result down for every user whose saved key and token were the ones used (a typed, unsaved pair is nobody's). */
export async function recordPushoverResult(userKey: string, appToken: string, error: string | null): Promise<void> {
  const rows = await prisma.setting.findMany({ where: { key: 'pushover_user_key', value: userKey, userId: { not: null } }, select: { userId: true } });
  for (const { userId } of rows) {
    if (userId != null && (await getSetting(userId, 'pushover_app_token'))?.value === appToken) await recordChannel(userId, 'pushover', error);
  }
}

export async function recordCheck(userId: number, name: string, error: string | null, now = new Date()): Promise<void> {
  const data = { lastRunAt: now, lastError: error?.slice(0, 200) ?? null, ...(error == null ? { lastOkAt: now } : {}) };
  await prisma.alertCheck.upsert({ where: { userId_name: { userId, name } }, create: { userId, name, ...data }, update: data });
}

export type PushoverSetup = { setup: ChannelSetup; creds: { key: string; token: string } | null };

/** The user's saved Pushover keys. A token that is saved but cannot be decrypted reads as an empty string everywhere else, i.e. as "not set". */
export async function pushoverSetup(userId: number): Promise<PushoverSetup> {
  const [key, token, raw] = await Promise.all([
    getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token'),
    prisma.setting.findFirst({ where: { userId, key: 'pushover_app_token' }, select: { value: true } }),
  ]);
  if (raw?.value && !token?.value) return { setup: 'unreadable', creds: null };
  if (key?.value && token?.value) return { setup: 'ready', creds: { key: key.value, token: token.value } };
  return { setup: key?.value || token?.value ? 'partial' : 'off', creds: null };
}

export function digestSetup(env: { DIGEST_QUEUE_URL?: string; DIGEST_QUEUE_TOKEN?: string } = process.env as Record<string, string | undefined>): ChannelSetup {
  return env.DIGEST_QUEUE_URL && env.DIGEST_QUEUE_TOKEN ? 'ready' : env.DIGEST_QUEUE_URL || env.DIGEST_QUEUE_TOKEN ? 'partial' : 'off';
}

export type AlertHealth = { channels: ChannelHealth[]; checks: CheckHealth[]; banner: Banner };

/** The daily email is the owner's only, so another user's only channel is Pushover. */
export async function loadAlertHealth(userId: number, now = new Date(), upMs = process.uptime() * 1000): Promise<AlertHealth> {
  const [ownerId, push, channelRows, checkRows] = await Promise.all([
    getOwnerUserId(), pushoverSetup(userId),
    prisma.alertChannel.findMany({ where: { userId } }),
    prisma.alertCheck.findMany({ where: { userId: { in: [userId, WHOLE_APP] } } }),
  ]);
  const owner = ownerId === userId;
  const rec = (c: ChannelName) => channelRows.find(r => r.channel === c) ?? null;
  const digest = digestSetup();
  const channels = [channelHealth('pushover', push.setup, rec('pushover')), ...(owner ? [channelHealth('digest', digest, rec('digest'))] : [])];
  const check = (id: number, name: string) => checkHealth(name, checkRows.find(r => r.userId === id && r.name === name) ?? null, now, upMs);
  const checks = [check(userId, 'money'), check(WHOLE_APP, 'deadlines'), ...(owner && digest === 'ready' ? [check(userId, 'digest')] : [])];
  let standby: string | null = null;
  if (checks.some(c => c.stale)) {
    const d = await shouldRunBackground('alert-health').catch(() => null);
    if (d && !d.run) standby = `This copy of the app does not run background jobs: the primary flag says "${d.flag}" and this copy is "${d.role}" (DR_INSTANCE).`;
  }
  return { channels, checks, banner: alertBanner(channels, checks, standby) };
}
