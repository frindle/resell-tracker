import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseBgTokens, bgAuthReason, redactTokens, BgAuthError, BgSessionExpiredError, isBgSessionExpired,
  refreshIsDead, needsBrowserLogin, shouldTryPasswordLogin, BG_LOGIN_RETRY_MS, pastedRefreshToken, deadSessionNext, bgMaintenance, bgTokenAccount,
} from './bgAuthTokens.ts';

test('deadSessionNext names a password login only when one will be tried', () => {
  // 12-01: the log said "trying the password login" while the CAPTCHA pause skipped it, which hid the real fix.
  assert.match(deadSessionNext(true, true), /trying the password login/);
  assert.doesNotMatch(deadSessionNext(true, false), /trying/);
  assert.match(deadSessionNext(true, false), /paused after a CAPTCHA: waiting for a sign-in at buyinggroup\.com/);
  assert.doesNotMatch(deadSessionNext(false, true), /trying/);
  assert.match(deadSessionNext(false, true), /no BuyingGroup password is saved/);
});

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ0b2tlbl90eXBlIjoicmVmcmVzaCJ9.c2lnbmF0dXJl';

test('parseBgTokens reads a refresh reply, keeping the rotated refresh token and its expiry', () => {
  const t = parseBgTokens({
    access: 'A1', access_expires_at: '2026-11-28T10:00:00Z', refresh: 'R2', refresh_expires_at: '2026-12-05T10:00:00Z',
  });
  assert.deepEqual(t, {
    access: 'A1', refresh: 'R2', accessExpiresAt: '2026-11-28T10:00:00.000Z', refreshExpiresAt: '2026-12-05T10:00:00.000Z',
  });
});

test('parseBgTokens reads expiries sent as Unix seconds, milliseconds or numeric strings', () => {
  // The live reply sends seconds; read as milliseconds they were saved as 1970-01-21 and the session showed expired.
  assert.equal(parseBgTokens({ refresh_expires_at: 1798479692 }).refreshExpiresAt, '2026-12-28T17:41:32.000Z');
  assert.equal(parseBgTokens({ refresh_expires_at: 1798479692.5 }).refreshExpiresAt, '2026-12-28T17:41:32.500Z');
  assert.equal(parseBgTokens({ access_expires_at: '1798479692' }).accessExpiresAt, '2026-12-28T17:41:32.000Z');
  assert.equal(parseBgTokens({ refresh_expires_at: 1798479692000 }).refreshExpiresAt, '2026-12-28T17:41:32.000Z');
});

test('parseBgTokens reads the nested login reply and the older key names', () => {
  assert.equal(parseBgTokens({ token: { access: 'A', refresh: 'R' } }).refresh, 'R');
  const old = parseBgTokens({ auth_token: 'A', refresh_token: 'R' });
  assert.equal(old.access, 'A');
  assert.equal(old.refresh, 'R');
});

test('parseBgTokens leaves what is missing empty, and bad dates null', () => {
  assert.deepEqual(parseBgTokens({ access: 'A', refresh_expires_at: 'not a date' }), {
    access: 'A', refresh: '', accessExpiresAt: null, refreshExpiresAt: null,
  });
  assert.deepEqual(parseBgTokens(null), { access: '', refresh: '', accessExpiresAt: null, refreshExpiresAt: null });
});

test('bgAuthReason gives BuyingGroup\'s own message and code', () => {
  const body = JSON.stringify({ code: 'INVALID_CAPTCHA', errors: { message: 'Captcha validation failed' } });
  assert.equal(bgAuthReason(body), 'Captcha validation failed: INVALID_CAPTCHA');
  assert.equal(bgAuthReason(JSON.stringify({ detail: 'Token is invalid or expired', code: 'token_not_valid' })), 'token_not_valid: Token is invalid or expired');
  assert.equal(bgAuthReason(''), 'empty reply');
  assert.equal(bgAuthReason('<html>  Bad\n gateway </html>'), '<html> Bad gateway </html>');
});

test('bgAuthReason and redactTokens never let a token through', () => {
  assert.equal(redactTokens(`bad ${JWT} here`), 'bad <token> here');
  assert.ok(!bgAuthReason(JSON.stringify({ detail: `refresh ${JWT} rejected` })).includes('eyJ'));
  assert.ok(!bgAuthReason(`x${'a'.repeat(60)}`).includes('a'.repeat(40)));
});

test('BgAuthError carries status and reason in its message', () => {
  const e = new BgAuthError('refresh', 401, 'token_not_valid');
  assert.equal(e.message, 'BuyingGroup token refresh failed (401): token_not_valid');
  assert.equal(new BgAuthError('login', null, 'x').message, 'BuyingGroup login failed (no status): x');
});

test('isBgSessionExpired matches by class and by name', () => {
  assert.ok(isBgSessionExpired(new BgSessionExpiredError()));
  const copy = new Error('x');
  copy.name = 'BgSessionExpiredError';
  assert.ok(isBgSessionExpired(copy));
  assert.ok(!isBgSessionExpired(new Error('BuyingGroup not configured')));
  assert.ok(!isBgSessionExpired('BgSessionExpiredError'));
});

test('a refused refresh is dead; an outage is not', () => {
  for (const s of [400, 401, 403]) assert.ok(refreshIsDead(s), String(s));
  for (const s of [429, 500, 502, 503, null]) assert.ok(!refreshIsDead(s), String(s));
});

test('bgMaintenance reads the notice BuyingGroup sends as a 200, and nothing else', () => {
  // 12-29: this reply was logged as a refusal, and would have counted as "tracking sent".
  assert.equal(bgMaintenance({ status: 'MAINTENANCE', message: 'm', payload: { maintenance_until: '2026-12-29T13:47:33+00:00' } }),
    'BuyingGroup is down for maintenance until 2026-12-29T13:47:33+00:00');
  assert.equal(bgMaintenance({ status: 'MAINTENANCE', payload: null }), 'BuyingGroup is down for maintenance');
  for (const real of [null, [], {}, { status: 'OK' }, { access: 'A' }]) assert.equal(bgMaintenance(real), null);
});

test('bgTokenAccount reads whose token it is, or null', () => {
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  assert.equal(bgTokenAccount(jwt({ user_id: 7 })), '7');
  assert.equal(bgTokenAccount(jwt({ token_type: 'refresh' })), null);
  for (const bad of [null, undefined, '', 'x', 'a.b.c']) assert.equal(bgTokenAccount(bad), null);
});

test('needsBrowserLogin only for a 400 about the CAPTCHA', () => {
  assert.ok(needsBrowserLogin(400, 'Captcha validation failed: INVALID_CAPTCHA'));
  assert.ok(!needsBrowserLogin(400, 'Invalid username or password'));
  assert.ok(!needsBrowserLogin(500, 'captcha service down'));
});

test('shouldTryPasswordLogin waits a day after a CAPTCHA refusal', () => {
  const now = new Date('2026-11-28T12:00:00Z');
  assert.ok(shouldTryPasswordLogin('', now));
  assert.ok(shouldTryPasswordLogin(null, now));
  assert.ok(shouldTryPasswordLogin('garbage', now));
  assert.ok(!shouldTryPasswordLogin('2026-11-28T01:44:00Z', now));
  assert.ok(shouldTryPasswordLogin(new Date(now.getTime() - BG_LOGIN_RETRY_MS).toISOString(), now));
});

test('pastedRefreshToken takes the bare token, a quoted one, or JSON', () => {
  assert.equal(pastedRefreshToken(JWT), JWT);
  assert.equal(pastedRefreshToken(`  "${JWT}"\n`), JWT);
  assert.equal(pastedRefreshToken(`'${JWT}'`), JWT);
  assert.equal(pastedRefreshToken(JSON.stringify({ refresh_token: JWT, auth_token: 'x.y.z' })), JWT);
  assert.equal(pastedRefreshToken(JSON.stringify({ token: { refresh: JWT } })), JWT);
});

test('pastedRefreshToken refuses what is not a token', () => {
  for (const v of ['', '   ', 'hunter2', 'null', '{not json', '{"access":"a"}', 42, undefined]) {
    assert.equal(pastedRefreshToken(v), '', String(v));
  }
});
