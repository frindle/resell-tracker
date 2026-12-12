import test from 'node:test';
import assert from 'node:assert/strict';
import { SITE_DOMAINS, isSite, isSiteSender, siteSettingKeys, detectSiteEmail, pickSiteEmail, type Site, type ListedMessage } from './siteAccountEmail.ts';

for (const site of Object.keys(SITE_DOMAINS) as Site[]) {
  const d = SITE_DOMAINS[site];
  test(`${site}: matches ${d} and subdomains, rejects lookalikes`, () => {
    assert.ok(isSiteSender(site, [`help@${d}`]));
    assert.ok(isSiteSender(site, [`Help@EMAIL.${d.toUpperCase()}`]));
    assert.ok(isSiteSender(site, [`a@x.y.${d}`]));
    assert.ok(!isSiteSender(site, [`a@${d}.example.net`]));
    assert.ok(!isSiteSender(site, [`a@not${d}`]));
    assert.ok(!isSiteSender(site, [`a@${d}x.com`]));
    assert.ok(!isSiteSender(site, [`${d}@example.com`]));
    assert.ok(!isSiteSender(site, ['']));
  });
}

test('a site does not match another site', () => {
  assert.ok(!isSiteSender('costco', ['a@walmart.com']));
  assert.ok(!isSiteSender('amazon', ['a@email.costco.com']));
});

test('settings keys follow <site>_login_email[_detected]', () => {
  assert.deepEqual(siteSettingKeys('costco'), { override: 'costco_login_email', detected: 'costco_login_email_detected' });
});

test('isSite allow-list', () => {
  for (const s of ['walmart', 'costco', 'amazon']) assert.ok(isSite(s));
  for (const s of ['target', '', null, 'toString', '__proto__', 'Walmart']) assert.ok(!isSite(s));
});

function mime(from: string, to: string): string {
  return [`From: ${from}`, `To: ${to}`, 'Subject: Your order', 'Date: Sun, 15 Nov 2026 20:00:00 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain', '', 'hi'].join('\r\n');
}
const NOW = Date.parse('2026-11-16T00:00:00Z');
function deps(rows: Array<{ from: string; to: string; at: string }>) {
  const list: ListedMessage[] = rows.map((r, i) => ({ id: String(i), to: 'inbox@orders.example.test', receivedAt: r.at }));
  return { now: NOW, inboxAddresses: [], list: async () => list, raw: async (id: string) => Buffer.from(mime(rows[Number(id)].from, rows[Number(id)].to)) };
}

test('detects the To of the newest store mail, per site', async () => {
  const rows = [
    { from: 'Costco <orders@email.costco.com>', to: 'a@example.com', at: '2026-11-15T00:00:00Z' },
    { from: 'Amazon <auto@amazon.com>', to: 'b@example.com', at: '2026-11-15T01:00:00Z' },
  ];
  assert.deepEqual(await detectSiteEmail('costco', deps(rows)), { email: 'a@example.com', reason: 'found' });
  assert.deepEqual(await detectSiteEmail('amazon', deps(rows)), { email: 'b@example.com', reason: 'found' });
  assert.deepEqual(await detectSiteEmail('walmart', deps(rows)), { email: null, reason: 'none' });
});

test('lookalike sender is ignored', async () => {
  const rows = [{ from: 'x@walmart.com.example.net', to: 'a@example.com', at: '2026-11-15T00:00:00Z' }, { from: 'x@notwalmart.com', to: 'a@example.com', at: '2026-11-14T00:00:00Z' }];
  assert.deepEqual(await detectSiteEmail('walmart', deps(rows)), { email: null, reason: 'none' });
});

test('two distinct addresses in 90 days -> none (ambiguous)', async () => {
  const rows = [{ from: 'a@costco.com', to: 'a@example.com', at: '2026-11-15T00:00:00Z' }, { from: 'a@costco.com', to: 'b@example.com', at: '2026-11-10T00:00:00Z' }];
  assert.deepEqual(await detectSiteEmail('costco', deps(rows)), { email: null, reason: 'ambiguous' });
});

test('override wins over cache; cache used otherwise', () => {
  assert.equal(pickSiteEmail({ costco_login_email: 'set@example.com', costco_login_email_detected: 'old@example.com' }, 'costco'), 'set@example.com');
  assert.equal(pickSiteEmail({ costco_login_email_detected: 'old@example.com' }, 'costco'), 'old@example.com');
  assert.equal(pickSiteEmail({ walmart_login_email: 'w@example.com' }, 'costco'), null);
});
