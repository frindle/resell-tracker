'use strict';

// Automatic Walmart sign-in with the "email me a code" option.
//
// When the Walmart session is dead, loginQueue.js calls tryAutoLogin() before it
// opens the manual login window. The flow: open Walmart's sign-in page, enter
// the account email (setting walmart_login_email), pick the emailed one-time
// code option (never password, never SMS), then poll the app for the code that
// reached the order inbox after "send code" was pressed
// (app/api/extension/walmart-code) and submit it.
//
// Anything unexpected -- a captcha or press-and-hold page, a password-only
// page, no code option, no code in time, a rejected code -- stops the attempt
// and hands back to today's manual login window. Never retries, never loops,
// never solves or bypasses a challenge. Neither the email address nor the code
// is logged; only step names and outcomes are.

const SIGN_IN_URL = 'https://www.walmart.com/account/login';
const WAIT_MS = 3 * 60 * 1000;
const POLL_MS = 10 * 1000;
const MAX_STEPS = 6;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const EMAIL_CODE_OPTION = /(?:e-?mail|send)[^.]{0,40}\b(?:one[- ]time\s+)?(?:code|passcode)\b|\b(?:code|passcode)\b[^.]{0,40}\be-?mail\b/i;
const NOT_EMAIL_CODE = /\b(?:text|sms|phone|call|password)\b/i;

/** What a Walmart sign-in page is, from its HTML: captcha | code | options | email | password-only | unknown. */
function classifyPage(html, url) {
  const h = String(html || '');
  const text = h.replace(/<script\b[\s\S]*?<\/script[^>]*>|<style\b[\s\S]*?<\/style[^>]*>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  // A challenge: never touched, only detected.
  if (/px-captcha|Press\s*(?:&amp;|&)\s*Hold|are you a (?:human|robot)|robot or human|verify you are (?:a )?human|\/blocked/i.test(h + ' ' + (url || ''))) return 'captcha';
  if (/<input[^>]*(?:autocomplete=["']one-time-code["']|(?:name|id)=["'][^"']*(?:otp|code|passcode)[^"']*["'])/i.test(h)) return 'code';
  const hasEmailInput = /<input[^>]*(?:type=["']email["']|(?:name|id)=["'][^"']*e-?mail[^"']*["']|autocomplete=["']username["'])/i.test(h);
  if (!hasEmailInput && optionLabels(h).some(l => EMAIL_CODE_OPTION.test(l) && !NOT_EMAIL_CODE.test(l.replace(/e-?mail/ig, '')))) return 'options';
  if (hasEmailInput) return 'email';
  if (/<input[^>]*type=["']password["']/i.test(h)) return 'password-only';
  if (/sign in or create account|enter your (?:phone number or )?email/i.test(text)) return 'email';
  return 'unknown';
}

// Visible labels of buttons, links and radio labels.
function optionLabels(html) {
  const out = [];
  for (const m of String(html).matchAll(/<(button|a|label)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const t = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
  }
  return out;
}

/**
 * The Playwright-backed page driver. Each action returns true when it found and
 * used its target. Selectors are by role/text with fallbacks, never by a
 * generated class name.
 */
function makeDriver(page) {
  const first = async (...locators) => {
    for (const l of locators) {
      try { const f = l.first(); if (await f.isVisible({ timeout: 1500 })) return f; } catch { /* next */ }
    }
    return null;
  };
  return {
    url: () => page.url(),
    html: () => page.content(),
    open: () => page.goto(SIGN_IN_URL, { waitUntil: 'domcontentloaded' }),
    async fillEmail(email) {
      const el = await first(
        page.getByRole('textbox', { name: /e-?mail|phone/i }),
        page.locator('input[type="email"]'),
        page.locator('input[name*="email" i], input[id*="email" i], input[autocomplete="username"]'));
      if (!el) return false;
      await el.fill(email);
      return true;
    },
    // The email the sign-in page already prefilled for a returning user, or ''.
    async prefilledEmail() {
      const el = await first(
        page.locator('input[type="email"]'),
        page.locator('input[name*="email" i], input[id*="email" i], input[autocomplete="username"]'));
      if (!el) return '';
      return String((await el.inputValue().catch(() => '')) || '').trim();
    },
    async pressContinue() {
      const el = await first(page.getByRole('button', { name: /^(?:continue|next|sign in)$/i }), page.locator('button[type="submit"]'));
      if (!el) return false;
      await el.click();
      return true;
    },
    async chooseEmailCode() {
      const el = await first(
        page.getByRole('button', { name: EMAIL_CODE_OPTION }),
        page.getByRole('link', { name: EMAIL_CODE_OPTION }),
        page.getByRole('radio', { name: EMAIL_CODE_OPTION }),
        page.getByText(EMAIL_CODE_OPTION));
      if (!el) return false;
      const label = String((await el.innerText().catch(() => '')) || '');
      if (NOT_EMAIL_CODE.test(label.replace(/e-?mail/ig, ''))) return false;
      await el.click();
      return true;
    },
    async fillCode(code) {
      const el = await first(
        page.locator('input[autocomplete="one-time-code"]'),
        page.locator('input[name*="code" i], input[id*="code" i], input[name*="otp" i], input[inputmode="numeric"]'));
      if (!el) return false;
      await el.fill(code);
      return true;
    },
    async submitCode() {
      const el = await first(page.getByRole('button', { name: /^(?:verify|submit|continue|sign in|confirm)$/i }), page.locator('button[type="submit"]'));
      if (!el) { await page.keyboard.press('Enter'); return true; }
      await el.click();
      return true;
    },
    async confirmLoggedIn() {
      const walmart = require('./walmart');
      await page.goto(walmart.ORDERS_URL, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
      if (await walmart.isLoggedOut(page)) return false;
      return page.evaluate(() =>
        document.querySelectorAll('a[href*="orderID="], a[href*="orderId="], a[href*="order-details"], [data-testid*="orderGroup"], [data-testid*="order-card"], [data-testid*="orderCard"]').length > 0
      ).catch(() => false);
    },
  };
}

const defaultSleep = ms => new Promise(r => setTimeout(r, ms));
// A human-ish pause between steps, 1.5-3.5 s.
const stepPause = () => 1500 + Math.floor(Math.random() * 2000);

/**
 * One attempt. Returns { ok: true } or { ok: false, reason }. `reason` is one of:
 * no-email, captcha, password-only, unknown-page, step-failed, stuck, no-code-option,
 * no-code, code-rejected, error.
 */
async function emailCodeLogin(driver, { email: emailIn, fetchCode, now = Date.now, sleep = defaultSleep, waitMs = WAIT_MS, pollMs = POLL_MS, pause = stepPause, log = console.log }) {
  let email = String(emailIn || '').trim();
  let detectedEmail = null; // only set when read from the sign-in page
  const step = name => log(`[walmart-auto-login] step=${name}`);
  const fail = reason => { log(`[walmart-auto-login] outcome=fallback reason=${reason}`); return { ok: false, reason }; };
  try {
    await driver.open();
    await sleep(pause());
    let sentAt = null;
    const seen = new Set();
    const usedCodes = new Set();
    for (let i = 0; i < MAX_STEPS; i++) {
      const state = classifyPage(await driver.html(), driver.url());
      step(state);
      if (state === 'captcha') return fail('captcha');
      if (state === 'password-only') return fail('password-only');
      if (state === 'unknown') return fail('unknown-page');
      if (seen.has(state) && state !== 'code') return fail('stuck');
      seen.add(state);

      if (state === 'email') {
        if (email) {
          if (!(await driver.fillEmail(email))) return fail('step-failed');
        } else {
          // No address known: use one the page prefilled, else hand back to the manual login.
          let pre = '';
          try { pre = driver.prefilledEmail ? String(await driver.prefilledEmail() || '').trim() : ''; } catch { /* none */ }
          if (!EMAIL_SHAPE.test(pre)) return fail('no-email');
          email = pre;
          detectedEmail = pre;
        }
        await sleep(pause());
        // Walmart may send a code as soon as the email is accepted.
        sentAt = now();
        if (!(await driver.pressContinue())) return fail('step-failed');
      } else if (state === 'options') {
        sentAt = now();
        if (!(await driver.chooseEmailCode())) return fail('no-code-option');
      } else if (state === 'code') {
        if (sentAt == null) return fail('stuck'); // a code page we did not ask for
        const start = now();
        let code = null;
        while (now() - start < waitMs) {
          let got = null;
          try { got = await fetchCode(sentAt); } catch { /* app unreachable: try again next poll */ }
          if (got && got.code && /^\d{6}$/.test(got.code) && !usedCodes.has(got.code)) { code = got.code; break; }
          await sleep(pollMs);
        }
        if (!code) return fail('no-code');
        usedCodes.add(code);
        if (!(await driver.fillCode(code))) return fail('step-failed');
        await sleep(pause());
        step('submit-code');
        await driver.submitCode();
        await sleep(pause() + 2000);
        if (await driver.confirmLoggedIn()) { log('[walmart-auto-login] outcome=logged-in'); return detectedEmail ? { ok: true, detectedEmail } : { ok: true }; }
        return fail('code-rejected');
      }
      await sleep(pause());
    }
    return fail('stuck');
  } catch (e) {
    // The message of a page error can quote what was typed; log the error name only.
    log(`[walmart-auto-login] outcome=fallback reason=error type=${(e && e.name) || 'Error'}`);
    return { ok: false, reason: 'error' };
  }
}

/**
 * The loginQueue hook. true when Walmart is signed in and the session saved;
 * false for every other outcome (caller opens the manual login window).
 */
async function tryAutoLogin({ context, page, lib = require('./lib'), cooldown = require('./loginCooldown'), env = process.env, run = emailCodeLogin, driverFor = makeDriver, log = console.log }) {
  try {
    if (env.WALMART_AUTO_LOGIN === 'off') return false;
    let settings = {};
    try { settings = await lib.getSettings(); } catch { return false; }
    if (String(settings.walmart_auto_login || '').toLowerCase() === 'off') return false;
    if (!cooldown.autoLoginAllowed('walmart')) { log('[walmart-auto-login] skipped: cooldown or recent attempt'); return false; }
    cooldown.recordAutoLoginAttempt('walmart'); // before the attempt: a crash must not reopen the window
    // Source order: manual setting, cached detection, Walmart's own mail; the sign-in page is the last resort (inside run).
    let email = String(settings.walmart_login_email || '').trim() || String(settings.walmart_login_email_detected || '').trim();
    if (!email && lib.fetchSiteEmail) {
      try {
        const got = await lib.fetchSiteEmail('walmart');
        const e = String((got && got.email) || '').trim();
        if (EMAIL_SHAPE.test(e)) {
          email = e;
          try { await lib.setSettings({ walmart_login_email_detected: e }); } catch { /* non-fatal */ }
        } else {
          log(`[walmart-auto-login] no account email from Walmart mail (${(got && got.reason) || 'none'}); trying the sign-in page`);
        }
      } catch { log('[walmart-auto-login] account email lookup failed; trying the sign-in page'); }
    }
    const out = await run(driverFor(page), { email, fetchCode: since => lib.fetchWalmartCode(since), log });
    if (!out.ok) {
      if (out.reason === 'no-email') log('[walmart-auto-login] no Walmart account email known: set walmart_login_email for automatic sign-in');
      return false;
    }
    if (out.detectedEmail) { try { await lib.setSettings({ walmart_login_email_detected: out.detectedEmail }); } catch { /* non-fatal */ } }
    const path = require('path');
    const fsp = require('fs/promises');
    const outPath = lib.sessionPath('walmart');
    await fsp.mkdir(path.dirname(outPath), { recursive: true });
    await context.storageState({ path: outPath });
    try { await lib.setSettings({ walmart_session_status: 'active', walmart_session_checked_at: new Date().toISOString() }); } catch { /* non-fatal */ }
    try { cooldown.clearCooldown('walmart'); } catch { /* non-fatal */ }
    log('[walmart-auto-login] session saved');
    return true;
  } catch (e) {
    log(`[walmart-auto-login] outcome=fallback reason=error type=${(e && e.name) || 'Error'}`);
    return false;
  }
}

module.exports = { classifyPage, emailCodeLogin, tryAutoLogin, makeDriver, SIGN_IN_URL, WAIT_MS, POLL_MS };
