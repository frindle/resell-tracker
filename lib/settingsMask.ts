// What GET /api/settings (and the other connection routes) may say about a stored secret: only that it is set,
// and for tokens the last 4 characters. Never a password, key, secret, cookie or token value, and never the
// ciphertext. On save, a blank or placeholder secret means "unchanged".
import { SENSITIVE_SETTING_KEYS, decryptSetting } from './secrets.ts';
import { shouldWriteSetting } from './settingsWrite.ts';

import { SECRET_PLACEHOLDER } from './secretPlaceholder.ts';
export { SECRET_PLACEHOLDER };
const SECRET_NAME = /password|passwd|token|secret|api_?key|cookie|refresh/i;
// Not secrets even though the name matches: timestamps and status flags kept beside a secret.
const NOT_SECRET_SUFFIX = /_(expires|expires_at|status|last_sync|updated_at|needs_login)$/;
const HINT_SUFFIX = /_(set|last4)$/;

export function isSecretSettingKey(key: string): boolean {
  if (SENSITIVE_SETTING_KEYS.has(key)) return true;
  if (NOT_SECRET_SUFFIX.test(key)) return false;
  return SECRET_NAME.test(key);
}

// A last-4 hint is for tokens and keys only, never passwords, and only when the value is long enough to stay private.
function mayHintLast4(key: string, value: string): boolean {
  return /token|api_?key/i.test(key) && !/password|passwd/i.test(key) && value.length >= 12;
}

type Row = { key: string; value: string };

export function maskSettings(rows: Row[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    if (r.key.startsWith('cf_upload_') || r.key === 'egift_default_email') continue; // handled elsewhere / never leave
    if (!isSecretSettingKey(r.key)) { out[r.key] = r.value; continue; }
    const plain = decryptSetting(r.value);
    if (!plain && !r.value) continue;
    // Ciphertext we cannot decrypt is still "set".
    out[`${r.key}_set`] = 'true';
    if (plain && mayHintLast4(r.key, plain)) out[`${r.key}_last4`] = plain.slice(-4);
  }
  return out;
}

/** The [key, value] pairs of a settings save that should be written. storedRaw: the rows as stored. */
export function settingsToWrite(body: Record<string, unknown>, storedRaw: Map<string, string>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(body)) {
    if (typeof value !== 'string') continue;
    if (HINT_SUFFIX.test(key) && isSecretSettingKey(key.replace(HINT_SUFFIX, ''))) continue; // display-only echoes
    if (isSecretSettingKey(key) && (value === '' || value === SECRET_PLACEHOLDER)) continue; // unchanged
    if (!shouldWriteSetting(key, value, storedRaw.get(key))) continue;
    out.push([key, value]);
  }
  return out;
}

/** BFMR web login: the credentials were stored server-side; the browser only learns that it worked. */
export function maskedLoginResult(r: { apiKey?: string; apiSecret?: string; extToken?: string | null }) {
  return { ok: true, apiKeySet: Boolean(r.apiKey), apiSecretSet: Boolean(r.apiSecret), extTokenSet: Boolean(r.extToken) };
}
