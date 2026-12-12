'use strict';
// sidecar/src/walmartEmailCodeLogin.js: page classification from fixture HTML,
// the sign-in flow against a scripted page and a fake app endpoint (the real
// lib.fetchWalmartCode talking HTTP), and the once-per-window gate.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-wec-'));
process.env.TRACKER_USER_ID = '1';

const EMAIL_PAGE = '<html><body><h1>Sign in or create account</h1><input type="email" name="email"><button>Continue</button></body></html>';
const OPTIONS_PAGE = '<html><body><h1>How do you want to sign in?</h1><button>Email me a code</button><button>Text me a code</button><a>Use password instead</a></body></html>';
const CODE_PAGE = '<html><body><h1>Enter your code</h1><input autocomplete="one-time-code" name="otp"><button>Verify</button></body></html>';
const CAPTCHA_PAGE = '<html><body><div id="px-captcha"></div><p>Press &amp; Hold to confirm you are a human</p></body></html>';
const PASSWORD_PAGE = '<html><body><input type="password" name="pw"><button>Sign in</button></body></html>';
const SMS_ONLY_PAGE = '<html><body><button>Text me a code</button></body></html>';

const mod = require('./src/walmartEmailCodeLogin');

(async () => {
  // classification
  assert.strictEqual(mod.classifyPage(EMAIL_PAGE, 'https://www.walmart.com/account/login'), 'email');
  assert.strictEqual(mod.classifyPage(OPTIONS_PAGE, ''), 'options');
  assert.strictEqual(mod.classifyPage(CODE_PAGE, ''), 'code');
  assert.strictEqual(mod.classifyPage(CAPTCHA_PAGE, ''), 'captcha');
  assert.strictEqual(mod.classifyPage(PASSWORD_PAGE, ''), 'password-only');
  assert.strictEqual(mod.classifyPage(SMS_ONLY_PAGE, ''), 'unknown', 'SMS is never an option');
  assert.strictEqual(mod.classifyPage('<html></html>', ''), 'unknown');

  // fake app endpoint: same rules as app/api/extension/walmart-code
  const mailbox = []; // { at, code, used }
  const asked = [];
  // stand-in for the app: global fetch answers the walmart-code endpoint, no listening socket
  process.env.TRACKER_URL = 'http://tracker.invalid';
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const since = Number(new URL(String(url)).searchParams.get('since'));
    asked.push(since);
    const m = mailbox.filter(x => !x.used && x.at >= since).sort((a, b) => b.at - a.at)[0];
    if (m) m.used = true;
    const body = m ? { code: m.code, receivedAt: new Date(m.at).toISOString() } : { code: null };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const lib = require('./src/lib');

  // scripted driver: pages advance on the actions a person would take
  function fakeDriver(pages, { loggedIn = true } = {}) {
    let i = 0;
    const calls = [];
    return {
      calls,
      url: () => 'https://www.walmart.com/account/login',
      html: async () => pages[Math.min(i, pages.length - 1)],
      open: async () => { calls.push('open'); },
      fillEmail: async e => { calls.push('fillEmail'); assert.ok(e); return true; },
      pressContinue: async () => { calls.push('continue'); i++; return true; },
      chooseEmailCode: async () => { calls.push('chooseEmailCode'); i++; return true; },
      fillCode: async c => { calls.push('fillCode:' + c); return true; },
      submitCode: async () => { calls.push('submit'); return true; },
      confirmLoggedIn: async () => loggedIn,
    };
  }
  const logs = [];
  let clock = 1_800_000_000_000;
  const base = (driverOpts = {}) => ({
    email: 'sam@example.com',
    fetchCode: since => lib.fetchWalmartCode(since),
    now: () => clock,
    sleep: async ms => { clock += ms; },
    pause: () => 0,
    waitMs: 3 * 60 * 1000,
    pollMs: 10 * 1000,
    log: l => logs.push(l),
    ...driverOpts,
  });

  // 1. happy path: the code arrives 25 s after "send"
  let d = fakeDriver([EMAIL_PAGE, OPTIONS_PAGE, CODE_PAGE]);
  const t0 = clock;
  mailbox.push({ at: t0 - 600_000, code: '111111', used: false }); // stale code from before
  const origSleep = base().sleep;
  let slept = 0;
  let out = await mod.emailCodeLogin(d, base({
    sleep: async ms => { await origSleep(ms); slept += ms; if (slept > 20_000 && !mailbox.some(m => m.code === '482913')) mailbox.push({ at: clock, code: '482913', used: false }); },
  }));
  assert.deepStrictEqual(out, { ok: true });
  assert.ok(d.calls.includes('fillCode:482913'), 'entered the fresh code: ' + d.calls);
  assert.ok(!d.calls.includes('fillCode:111111'), 'stale code ignored');
  assert.ok(asked.every(s => s >= t0), 'asked only for mail since the send time');
  assert.ok(mailbox.find(m => m.code === '482913').used, 'code consumed');
  const text = logs.join('\n');
  assert.ok(!/sam@example\.com|482913/.test(text), 'no email or code in logs');

  // 2. no code before the timeout -> fallback, and it stops (no loop)
  logs.length = 0; mailbox.length = 0; asked.length = 0;
  d = fakeDriver([EMAIL_PAGE, OPTIONS_PAGE, CODE_PAGE]);
  out = await mod.emailCodeLogin(d, base({ waitMs: 60_000 }));
  assert.deepStrictEqual(out, { ok: false, reason: 'no-code' });
  assert.ok(!d.calls.some(c => c.startsWith('fillCode')), 'nothing typed');
  assert.ok(asked.length >= 5 && asked.length <= 7, 'polled about every 10 s: ' + asked.length);
  assert.strictEqual(d.calls.filter(c => c === 'chooseEmailCode').length, 1, 'one send only');

  // 3. a code older than the send time is ignored
  mailbox.length = 0; asked.length = 0;
  mailbox.push({ at: clock - 120_000, code: '222222', used: false });
  d = fakeDriver([EMAIL_PAGE, OPTIONS_PAGE, CODE_PAGE]);
  out = await mod.emailCodeLogin(d, base({ waitMs: 30_000 }));
  assert.strictEqual(out.reason, 'no-code');
  assert.ok(!mailbox[0].used, 'old code never handed out');

  // 4. captcha page -> fallback, nothing filled
  d = fakeDriver([CAPTCHA_PAGE]);
  out = await mod.emailCodeLogin(d, base());
  assert.deepStrictEqual(out, { ok: false, reason: 'captcha' });
  assert.deepStrictEqual(d.calls, ['open']);
  // captcha after the email step
  d = fakeDriver([EMAIL_PAGE, CAPTCHA_PAGE]);
  out = await mod.emailCodeLogin(d, base());
  assert.strictEqual(out.reason, 'captcha');
  assert.ok(!d.calls.includes('chooseEmailCode'));
  // password-only page, no email setting
  out = await mod.emailCodeLogin(fakeDriver([PASSWORD_PAGE]), base());
  assert.strictEqual(out.reason, 'password-only');
  out = await mod.emailCodeLogin(fakeDriver([EMAIL_PAGE]), base({ email: '' }));
  assert.strictEqual(out.reason, 'no-email');

  // 5. code used once: a code the app hands out twice is not typed twice
  mailbox.length = 0;
  let calls = 0;
  d = fakeDriver([EMAIL_PAGE, OPTIONS_PAGE, CODE_PAGE], { loggedIn: false });
  out = await mod.emailCodeLogin(d, base({ fetchCode: async () => { calls++; return { code: '333333' }; } }));
  assert.strictEqual(out.reason, 'code-rejected', 'a rejected code ends the attempt');
  assert.strictEqual(d.calls.filter(c => c === 'fillCode:333333').length, 1);
  assert.strictEqual(calls, 1);

  // 6. tryAutoLogin: one automatic attempt per window, then manual path
  const cd = require('./src/loginCooldown');
  cd.clearCooldown('walmart');
  let ran = 0;
  const saved = [];
  const fakeLib = { getSettings: async () => ({ walmart_login_email: 'sam@example.com' }), setSettings: async s => saved.push(s), sessionPath: () => path.join(process.env.DATA_DIR, 'w.json'), fetchWalmartCode: async () => ({ code: null }) };
  const ctx = { storageState: async ({ path: p }) => fs.writeFileSync(p, '{}') };
  const args = res => ({ context: ctx, page: {}, lib: fakeLib, cooldown: cd, driverFor: () => ({}), log: () => {}, run: async () => { ran++; return res; } });
  assert.strictEqual(await mod.tryAutoLogin(args({ ok: false, reason: 'no-code' })), false);
  assert.strictEqual(ran, 1);
  assert.strictEqual(await mod.tryAutoLogin(args({ ok: true })), false, 'second attempt in the same window is refused');
  assert.strictEqual(ran, 1);
  cd.clearCooldown('walmart');
  assert.strictEqual(await mod.tryAutoLogin(args({ ok: true })), true);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'w.json')), 'session saved');
  assert.strictEqual(saved[0].walmart_session_status, 'active');
  // no email anywhere -> still attempted, with an empty email so the page prefill can be used;
  // when that fails ('no-email') the manual path is unchanged
  cd.clearCooldown('walmart'); ran = 0;
  fakeLib.getSettings = async () => ({});
  const lines = [];
  let seenEmail = 'unset';
  const noEmail = { ...args({ ok: false, reason: 'no-email' }), log: l => lines.push(l), run: async (_d, o) => { seenEmail = o.email; return { ok: false, reason: 'no-email' }; } };
  assert.strictEqual(await mod.tryAutoLogin(noEmail), false);
  assert.strictEqual(seenEmail, '');
  assert.strictEqual(lines.filter(l => /set walmart_login_email/.test(l)).length, 1);
  // setting wins over the cached and the derived address; derived address is looked up only when needed
  const emailArgs = (settings, derived) => {
    let looked = 0, got = 'unset'; const sv = [];
    fakeLib.getSettings = async () => settings;
    fakeLib.fetchSiteEmail = async site => { assert.strictEqual(site, 'walmart'); looked++; return derived; };
    fakeLib.setSettings = async s2 => sv.push(s2);
    return { a: { ...args({ ok: false }), run: async (_d, o) => { got = o.email; return { ok: false }; } }, res: () => ({ looked, got, sv }) };
  };
  let t = emailArgs({ walmart_login_email: 'set@example.com', walmart_login_email_detected: 'old@example.com' }, { email: 'mail@example.com' });
  cd.clearCooldown('walmart'); await mod.tryAutoLogin(t.a);
  assert.deepStrictEqual([t.res().got, t.res().looked], ['set@example.com', 0]);
  t = emailArgs({ walmart_login_email_detected: 'old@example.com' }, { email: 'mail@example.com' });
  cd.clearCooldown('walmart'); await mod.tryAutoLogin(t.a);
  assert.deepStrictEqual([t.res().got, t.res().looked], ['old@example.com', 0], 'cached value used without a new lookup');
  t = emailArgs({}, { email: 'mail@example.com', reason: 'found' });
  cd.clearCooldown('walmart'); await mod.tryAutoLogin(t.a);
  assert.strictEqual(t.res().got, 'mail@example.com');
  assert.deepStrictEqual(t.res().sv, [{ walmart_login_email_detected: 'mail@example.com' }], 'derived address cached');
  // two distinct addresses (server answers none) -> no address, nothing cached
  t = emailArgs({}, { email: null, reason: 'ambiguous' });
  cd.clearCooldown('walmart'); await mod.tryAutoLogin(t.a);
  assert.deepStrictEqual([t.res().got, t.res().sv.length], ['', 0]);
  // page prefill used when mail gives nothing, and cached after a successful login
  t = emailArgs({}, { email: null, reason: 'none' });
  const prefillDriver = fakeDriver([EMAIL_PAGE, OPTIONS_PAGE, CODE_PAGE]);
  prefillDriver.prefilledEmail = async () => 'page@example.com';
  mailbox.push({ at: clock + 5000, code: '777777', used: false });
  out = await mod.emailCodeLogin(prefillDriver, { ...base({ email: '' }) });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.detectedEmail, 'page@example.com');
  assert.ok(!prefillDriver.calls.includes('fillEmail'), 'prefilled address is not retyped');
  fakeLib.fetchSiteEmail = undefined;
  fakeLib.setSettings = async s2 => saved.push(s2);
  // active throttle cooldown -> not attempted
  fakeLib.getSettings = async () => ({ walmart_login_email: 'sam@example.com' });
  cd.recordThrottle('walmart');
  assert.strictEqual(await mod.tryAutoLogin(args({ ok: true })), false);
  assert.strictEqual(ran, 0);
  cd.clearCooldown('walmart');

  global.fetch = realFetch;
  console.log('walmart email-code login: all passed');
})().catch(e => { console.error(e); process.exit(1); });
