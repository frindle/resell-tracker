import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseRawOrderEmail } from './emailMessage.ts';
import { isOrderEmail } from './emailParse.ts';
import { CASHSTAR_URL_RE, CASHSTAR_LINK_RE, isCashstarSender } from './cashstarGift.ts';
import { handledByGiftIngest, dataUnused, triageCandidates } from './inboxTriage.ts';

// Sanitized fixtures: fake order number and tokens, $100.00 face, $95.00 paid, 15 Jan 2026.
const eml = (n: string) => readFileSync(new URL(`./fixtures/cashstar/${n}.eml`, import.meta.url), 'utf8');
const TOKEN = 'FAKEtoken0000000000000001';
const LINK = `https://bestbuy.cashstar.com/gift-card/view/${TOKEN}/`;

test('receipt: order number, face, paid, last 4; not an importable order', async () => {
  const r = await parseRawOrderEmail(eml('receipt'), 'r1', { shared: true });
  assert.ok(r);
  const { at, ...rest } = r.cashstarGift as { at: string };
  assert.deepEqual(rest, { kind: 'receipt', orderNumber: 'TESTORDERXQ1', face: 100, paid: 95, last4: '0000' });
  assert.ok(at);
  assert.equal(new Date(at).toISOString().slice(0, 10), '2026-01-15');
  assert.equal(isOrderEmail(r), false);
  assert.equal(dataUnused(r), false);
});

test('delivery: one deduped link, face and paid; never in the snippet or the JSON', async () => {
  const r = await parseRawOrderEmail(eml('delivery'), 'd1', { shared: true });
  assert.ok(r);
  const g = r.cashstarGift;
  assert.equal(g?.kind, 'delivery');
  if (g?.kind === 'delivery') {
    assert.equal(g.link, LINK);
    assert.equal(CASHSTAR_LINK_RE.test(g.link), true);
    assert.deepEqual([g.face, g.paid], [100, 95]);
    assert.equal(g.to, 'buyer@orders.example.com'); // the gift card page asks for this address
  }
  assert.equal(isOrderEmail(r), false);
  // #641: handled by the gift ingest, so triage neither lists it nor files a parser report.
  assert.equal(dataUnused(r), false);
  assert.deepEqual(triageCandidates([['d1', r]]), []);
  assert.equal(handledByGiftIngest('bestbuygiftcards@cashstar.com', 'Here is your e-gift cards from Best Buy®!'), true);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  assert.ok(!JSON.stringify({ ...r }).includes(TOKEN));
});

test('self-service mail: no action, and no login link in the output', async () => {
  const r = await parseRawOrderEmail(eml('selfservice'), 's1', { shared: true });
  assert.ok(r);
  assert.equal(r.cashstarGift?.kind, 'other');
  assert.equal(isOrderEmail(r), false);
  assert.equal(dataUnused(r), true);
  assert.doesNotMatch(JSON.stringify(r), /self_service\/login/);
});

test('sender rule, triage and scrub', () => {
  assert.equal(isCashstarSender('Best Buy Gift Cards <bestbuygiftcards@cashstar.com>'), true);
  assert.equal(isCashstarSender('x@notcashstar.com.evil.example'), false);
  for (const bad of ['x@cashstar.com.evil.example', 'x@cashstar.com-mail.example', '"bestbuygiftcards@cashstar.com" <x@evil.example>']) {
    assert.equal(isCashstarSender(bad), false, bad);
    assert.equal(handledByGiftIngest(bad, 'anything'), false, bad);
  }
  assert.equal(handledByGiftIngest('bestbuygiftcards@cashstar.com', 'anything'), true);
  assert.equal(`see ${LINK} now`.replace(CASHSTAR_URL_RE, '[CashStar link]'), 'see [CashStar link] now');
  for (const bad of ['http://bestbuy.cashstar.com/gift-card/view/abc/', 'https://bestbuy.cashstar.com/gift-card/view/abc', 'https://evil.example/gift-card/view/abc/', 'https://bestbuy.cashstar.com.evil.example/gift-card/view/abc/']) {
    assert.equal(CASHSTAR_LINK_RE.test(bad), false, bad);
  }
});
