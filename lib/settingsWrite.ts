// GET /api/settings hands the settings page the values as stored, and for
// sensitive keys that is ciphertext. The page saves every field back, so a
// secret the user did not touch arrives at POST already encrypted; encrypting
// it again makes the stored value undecryptable (the CardCenter/BigSky logins
// break). A sensitive value that is unchanged, or already ciphertext, is not
// written.
import { SENSITIVE_SETTING_KEYS, isEncrypted } from './secrets.ts';

export function shouldWriteSetting(key: string, incoming: string, storedRaw: string | null | undefined): boolean {
  if (!SENSITIVE_SETTING_KEYS.has(key)) return true;
  if (isEncrypted(incoming)) return false; // a round-tripped ciphertext, never new plaintext
  if (storedRaw != null && incoming === storedRaw) return false; // legacy plaintext row, unchanged
  return true;
}
