// Is anybody being told? Works out, from what was last recorded, whether each alert channel works, whether the checks still
// run, and what the banner says. Pure: lib/alertHealth.ts reads the database.

const HOUR = 3600_000;
/** A check that has not finished well in this long is stale: every one of them runs at least every 6 hours. */
export const CHECK_STALE_MS = 24 * HOUR;
/** After a start, a check that never ran is given this long before the banner says so. */
export const START_GRACE_MS = 30 * 60_000;

export type ChannelName = 'pushover' | 'digest';
export type ChannelRecord = { lastSuccessAt: Date | null; lastFailureAt: Date | null; failingSince?: Date | null; lastError: string | null } | null;
/** ready: both parts set. partial: one part set. unreadable: the saved token cannot be decrypted. off: nothing set. */
export type ChannelSetup = 'ready' | 'partial' | 'unreadable' | 'off';

export type ChannelHealth = {
  channel: ChannelName;
  label: string;
  setup: ChannelSetup;
  /** null: set up, but nothing was sent or checked yet. */
  working: boolean | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  /** What to do about it, in one sentence; null when it works. */
  fix: string | null;
};

export type CheckRecord = { name: string; lastRunAt: Date | null; lastOkAt: Date | null; lastError: string | null };
export type CheckHealth = { name: string; label: string; stale: boolean; lastRunAt: string | null; lastOkAt: string | null; lastError: string | null };

export const CHANNEL_LABEL: Record<ChannelName, string> = { pushover: 'Phone (Pushover)', digest: 'Daily email (digest)' };
export const CHECK_LABEL: Record<string, string> = { money: 'Money missing check', digest: 'Daily email lines', deadlines: 'Ship-by and refund reminders' };

const FIX: Record<ChannelName, Record<Exclude<ChannelSetup, 'ready'>, string>> = {
  pushover: {
    off: 'Add your Pushover user key and app token in Settings.',
    partial: 'Pushover needs both a user key and an app token: one is missing in Settings.',
    unreadable: 'The saved Pushover token cannot be read (EXTENSION_DATA_KEY is missing or changed on the server). Type the token again in Settings.',
  },
  digest: {
    off: 'DIGEST_QUEUE_URL and DIGEST_QUEUE_TOKEN are not set on the server.',
    partial: 'The server has only one of DIGEST_QUEUE_URL and DIGEST_QUEUE_TOKEN: both are needed.',
    unreadable: 'The digest token cannot be read.',
  },
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function channelHealth(channel: ChannelName, setup: ChannelSetup, rec: ChannelRecord): ChannelHealth {
  const ok = rec?.lastSuccessAt?.getTime() ?? null, bad = rec?.lastFailureAt?.getTime() ?? null;
  const working = setup !== 'ready' ? false : ok == null && bad == null ? null : bad == null || (ok != null && ok >= bad);
  return {
    channel, label: CHANNEL_LABEL[channel], setup, working,
    lastSuccessAt: iso(rec?.lastSuccessAt), lastFailureAt: iso(rec?.lastFailureAt), lastError: rec?.lastError ?? null,
    fix: setup !== 'ready' ? FIX[channel][setup] : working === false ? `The last try failed${rec?.lastError ? `: ${rec.lastError}` : ''}.` : null,
  };
}

export function checkHealth(name: string, rec: CheckRecord | null, now: Date, upMs: number): CheckHealth {
  const last = rec?.lastOkAt ?? null;
  const stale = last ? now.getTime() - last.getTime() > CHECK_STALE_MS : upMs > START_GRACE_MS;
  return { name, label: CHECK_LABEL[name] ?? name, stale, lastRunAt: iso(rec?.lastRunAt), lastOkAt: iso(last), lastError: rec?.lastError ?? null };
}

export type Banner = { title: string; lines: string[] } | null;

/**
 * The banner: shown when no channel works, or when a check has not finished in a day. `standby` is set when this copy of the app
 * is not the one that runs background jobs (lib/primaryFlag.ts), which is why its checks are old.
 */
export function alertBanner(channels: readonly ChannelHealth[], checks: readonly CheckHealth[], standby: string | null = null): Banner {
  const lines: string[] = [];
  const dead = channels.every(c => c.working === false);
  if (dead) for (const c of channels) lines.push(`${c.label}: ${c.fix}`);
  const stale = checks.filter(c => c.stale);
  for (const c of stale) lines.push(`${c.label}: ${c.lastOkAt ? `last finished ${new Date(c.lastOkAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} Pacific` : 'has never finished'}${c.lastError ? ` (${c.lastError})` : ''}.`);
  if (stale.length && standby) lines.push(standby);
  if (!lines.length) return null;
  return { title: dead ? 'Alerts cannot reach you' : 'An alert check has stopped', lines };
}
