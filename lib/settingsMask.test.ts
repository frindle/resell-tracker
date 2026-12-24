import test from 'node:test';
import assert from 'node:assert/strict';
import { maskSettings, settingsToWrite, isSecretSettingKey, SECRET_PLACEHOLDER, maskedLoginResult } from './settingsMask.ts';
import { resolveBgLoginCreds } from './bgLoginCreds.ts';
import { encryptSetting } from './secrets.ts';

process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32);

const SECRETS: Record<string, string> = {
  bg_password: 'test-bg-pass-1111',
  bg_access_token: 'test-access-tok-2222abcd',
  bg_refresh_token: 'test-refresh-tok-3333wxyz',
  bfmr_api_key: 'test-bfmr-key-4444',
  bfmr_api_secret: 'test-bfmr-secret-5555',
  bfmr_password: 'test-bfmr-pass-6666',
  bigsky_cookie: 'session=test-cookie-7777',
  cc_password: 'test-cc-pass-8888',
  cc_session_cookies: 'test-cc-cookies-9999',
  pushover_app_token: 'test-pushover-tok-0000',
  vnc_password: 'test-vnc-pass-1212',
  gmail_app_password: 'test-gmail-pass-3434',
};
const plainRows = () => [
  ...Object.entries(SECRETS).map(([key, value]) => ({ key, value })),
  { key: 'bg_email', value: 'buyer@example.test' },
  { key: 'bg_sync_start_date', value: '2026-01-01' },
];
const cipherRows = () => [
  ...Object.entries(SECRETS).map(([key, value]) => ({ key, value: encryptSetting(value) })),
  { key: 'bg_email', value: 'buyer@example.test' },
];

for (const [label, rows] of [['plaintext rows', plainRows], ['encrypted rows', cipherRows]] as const) {
  test(`GET /api/settings body contains no secret value (${label})`, () => {
    const body = JSON.stringify(maskSettings(rows()));
    for (const v of Object.values(SECRETS)) assert.ok(!body.includes(v), `leaked ${v}`);
    assert.ok(!body.includes('v1:'), 'ciphertext leaked');
  });
}

test('non-secret settings pass through; secrets report only that they are set', () => {
  const out = maskSettings(plainRows());
  assert.equal(out.bg_email, 'buyer@example.test');
  assert.equal(out.bg_sync_start_date, '2026-01-01');
  assert.equal(out.bg_password, undefined);
  assert.equal(out.bg_password_set, 'true');
  assert.equal(out.vnc_password_set, 'true');
});

test('passwords never get a last-4 hint; tokens may', () => {
  const out = maskSettings(plainRows());
  assert.equal(out.bg_password_last4, undefined);
  assert.equal(out.cc_password_last4, undefined);
  assert.equal(out.vnc_password_last4, undefined);
  assert.equal(out.bg_refresh_token_last4, 'wxyz');
  assert.equal(out.pushover_app_token_last4, '0000');
});

test('an empty stored secret is not reported as set; short tokens get no hint', () => {
  const out = maskSettings([{ key: 'bg_password', value: '' }, { key: 'bg_access_token', value: 'abcd' }]);
  assert.equal(out.bg_password_set, undefined);
  assert.equal(out.bg_access_token_set, 'true');
  assert.equal(out.bg_access_token_last4, undefined);
});

test('cf_upload_ rows, the default eGift address and the card issue list stay out', () => {
  const out = maskSettings([{ key: 'cf_upload_client_secret', value: 'test-cf-secret' }, { key: 'egift_default_email', value: 'x@example.test' }, { key: 'cc_card_issues', value: '[]' }]);
  assert.deepEqual(out, {});
});

test('isSecretSettingKey', () => {
  for (const k of Object.keys(SECRETS)) assert.equal(isSecretSettingKey(k), true, k);
  for (const k of ['bg_email', 'cc_email', 'pushover_user_key', 'bigsky_session_expires', 'bg_sync_start_date']) assert.equal(isSecretSettingKey(k), false, k);
});

test('a save with the placeholder keeps the stored secret', () => {
  const stored = new Map(Object.entries(SECRETS).map(([k, v]) => [k, encryptSetting(v)]));
  const form = { bg_email: 'new@example.test', bg_password: SECRET_PLACEHOLDER, bfmr_api_secret: SECRET_PLACEHOLDER, cc_password: SECRET_PLACEHOLDER, vnc_password: SECRET_PLACEHOLDER, pushover_app_token: SECRET_PLACEHOLDER, bigsky_cookie: SECRET_PLACEHOLDER };
  const writes = settingsToWrite(form, stored);
  assert.deepEqual(writes, [['bg_email', 'new@example.test']]);
});

test('omitted secret keys and echoed _set/_last4 hints are not written', () => {
  const writes = settingsToWrite({ bg_email: 'a@example.test', bg_password_set: 'true', bg_refresh_token_last4: 'wxyz' }, new Map());
  assert.deepEqual(writes, [['bg_email', 'a@example.test']]);
});

test('a newly typed secret is written', () => {
  const writes = settingsToWrite({ bg_password: 'test-new-pass-5656', bigsky_cookie: 'session=test-new' }, new Map([['bg_password', encryptSetting('old')]]));
  assert.deepEqual(writes, [['bg_password', 'test-new-pass-5656'], ['bigsky_cookie', 'session=test-new']]);
});

test('BFMR web-login response carries no key, secret or token', () => {
  const body = JSON.stringify(maskedLoginResult({ apiKey: SECRETS.bfmr_api_key, apiSecret: SECRETS.bfmr_api_secret, extToken: 'test-ext-tok-7878' }));
  for (const v of [SECRETS.bfmr_api_key, SECRETS.bfmr_api_secret, 'test-ext-tok-7878']) assert.ok(!body.includes(v));
  assert.equal(JSON.parse(body).ok, true);
});

test('an explicit clear removes the stored secrets; a blank does not', () => {
  const stored = new Map(Object.entries(SECRETS).map(([k, v]) => [k, encryptSetting(v)]));
  const keys = ['bigsky_cookie', 'bg_password', 'cc_password', 'pushover_app_token', 'vnc_password'];
  assert.deepEqual(settingsToWrite(Object.fromEntries(keys.map(k => [k, ''])), stored), []);
  const writes = settingsToWrite({ clear: keys }, stored);
  assert.deepEqual(writes.map(([k]) => k).sort(), [...keys].sort());
  for (const [, v] of writes) assert.equal(v, '');
});

test('the BFMR session xsrf token is masked', () => {
  assert.equal(isSecretSettingKey('bfmr_session_xsrf'), true);
  const out = maskSettings([{ key: 'bfmr_session_xsrf', value: 'test-xsrf-value-1234567' }]);
  assert.equal(out.bfmr_session_xsrf, undefined);
  assert.equal(out.bfmr_session_xsrf_set, 'true');
  assert.ok(!JSON.stringify(out).includes('test-xsrf-value'));
});

test('a blank secret stored encrypted is not reported as set', () => {
  const out = maskSettings([{ key: 'bg_password', value: encryptSetting('') }, { key: 'cc_password', value: 'v1:aXY=:dGFn:' }]);
  assert.equal(out.bg_password_set, undefined);
  assert.equal(out.cc_password_set, undefined);
});

test('BuyingGroup test login: a typed password is used, a different email without one is rejected', () => {
  const stored = { email: 'old@example.test', password: 'stored-pass' };
  assert.ok(resolveBgLoginCreds({ email: 'new@example.test', password: '' }, stored).error);
  assert.ok(resolveBgLoginCreds({ email: 'new@example.test', password: SECRET_PLACEHOLDER }, stored).error);
  assert.deepEqual(resolveBgLoginCreds({ email: '', password: 'typed' }, stored), { email: 'old@example.test', password: 'typed' });
  assert.deepEqual(resolveBgLoginCreds({}, stored), stored);
});

// ---- fix round 2 ----
test('stored value that cannot be decrypted is reported set + unreadable; blank stays not set', () => {
  const cipher = encryptSetting('test-bg-pass-1111');
  process.env.EXTENSION_DATA_KEY = 'ef'.repeat(32); // wrong key
  const wrong = maskSettings([{ key: 'bg_password', value: cipher }]);
  assert.equal(wrong.bg_password_set, 'true');
  assert.equal(wrong.bg_password_unreadable, 'true');
  delete process.env.EXTENSION_DATA_KEY; // no key
  const none = maskSettings([{ key: 'cc_password', value: cipher }]);
  assert.equal(none.cc_password_set, 'true');
  assert.equal(none.cc_password_unreadable, 'true');
  process.env.EXTENSION_DATA_KEY = 'cd'.repeat(32);
  const blank = maskSettings([{ key: 'bg_password', value: '' }, { key: 'cc_password', value: encryptSetting('') }]);
  assert.deepEqual(blank, {});
  const ok = maskSettings([{ key: 'bg_password', value: cipher }]);
  assert.equal(ok.bg_password_unreadable, undefined);
  assert.ok(!JSON.stringify(wrong).includes('v1:'));
});

test('saving other fields never wipes a stored secret; only an explicit clear does', () => {
  const stored = new Map([['bg_password', 'v1:aa:bb:cc'], ['cc_password', 'v1:aa:bb:cc'], ['pushover_app_token', 'v1:aa:bb:cc']]);
  const w = settingsToWrite({ bg_email: 'buyer@example.test', bg_password: '', cc_password: '', pushover_app_token: '', bg_sync_start_date: '2026-02-02' }, stored);
  assert.deepEqual(w.map(([k]) => k).sort(), ['bg_email', 'bg_sync_start_date']);
  const c = settingsToWrite({ bg_sync_start_date: '2026-02-02', clear: ['bg_password'] }, stored);
  assert.deepEqual(c, [['bg_sync_start_date', '2026-02-02'], ['bg_password', '']]);
  assert.deepEqual(settingsToWrite({ clear: ['bg_email', 'bg_password'] }, stored), [['bg_password', '']]); // non-secret keys cannot be cleared this way
  assert.deepEqual(settingsToWrite({ bg_password: '' }, stored, ['cc_password']), [['cc_password', '']]);
});

test('the mask string is unchanged for every secret key', () => {
  for (const k of Object.keys(SECRETS)) assert.deepEqual(settingsToWrite({ [k]: SECRET_PLACEHOLDER }, new Map()), []);
});

test('login creds fall back as a pair', () => {
  const stored = { email: 'buyer@example.test', password: 'test-stored-pw' };
  assert.deepEqual(resolveBgLoginCreds({}, stored), stored);
  assert.deepEqual(resolveBgLoginCreds({ email: '', password: SECRET_PLACEHOLDER }, stored), stored);
  assert.deepEqual(resolveBgLoginCreds({ email: 'Buyer@Example.test', password: '' }, stored), stored);
  const r = resolveBgLoginCreds({ email: 'other@example.test', password: '' }, stored);
  assert.ok(r.error); assert.equal(r.password, undefined);
  assert.ok(resolveBgLoginCreds({ email: 'other@example.test', password: SECRET_PLACEHOLDER }, stored).error);
  assert.deepEqual(resolveBgLoginCreds({ email: 'other@example.test', password: 'typed' }, stored), { email: 'other@example.test', password: 'typed' });
});

test('new secret key names match; status/flag keys do not', () => {
  for (const k of ['walmart_session_cookie_jar', 'x_bearer', 'x_private_key', 'x_auth_header', 'x_jwt', 'bfmr_session_token']) assert.ok(isSecretSettingKey(k), k);
  for (const k of ['walmart_session_status', 'bg_session_expired_at', 'bigsky_session_updated', 'walmart_session_checked_at', 'x_auth_enabled', 'bfmr_session_expires', 'bg_sync_start_date']) assert.ok(!isSecretSettingKey(k), k);
});
