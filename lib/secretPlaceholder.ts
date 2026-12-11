// Client-safe (no node imports): what the settings page shows in a secret field that is already saved.
// Posting it back, or a blank, means "keep the stored value".
export const SECRET_PLACEHOLDER = '••••••••';
export const unmasked = (v: string): string => (v === SECRET_PLACEHOLDER ? '' : v);
