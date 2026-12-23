import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonReturnEmail, qrImageUrlFromHtml, isAmazonSender } from './amazonReturnEmail.ts';
import { fetchQrImage, QR_MAX_BYTES, QR_TIMEOUT_MS } from './amazonQrFetch.ts';
import type { Resolver } from './safeFetch.ts';
import {
  queueAmazonReturnLabelFetches, stuckFetchCutoff, stuckFetchWhere, FETCH_RETURN_LABEL, type QueueDeps, type LabelOrder,
  blocksRequeue, FETCH_RETURN_LABEL_MAX_QUEUED,
} from './amazonReturnLabelQueue.ts';
import { amazonQrSourceKey, amazonLabelSourceKey } from './amazonReturnLabel.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';

const CONTRACT = '11111111-2222-4333-8444-555555555555';
const PREP = `https://www.amazon.com/spr/returns/prep?contractId=${CONTRACT}&rmaId=QxTestAbcRRMA&orderId=111-0000001-0000002&ingress=prep_email`;
const BODY = `Your return request is confirmed. View return request (${PREP}) Order # 111-0000001-0000002 Reason for return: Damaged`;
const SUBJECT = 'Return request confirmed for Example Headset';
const FROM = 'Amazon <returns@amazon.com>';
const domainOfFrom = (from: string): string | null => { const a = /<([^>]*)>/.exec(from)?.[1] ?? from; return a.includes('@') ? a.slice(a.lastIndexOf('@') + 1).toLowerCase() : null; };
const parse = (html: string, from: string = FROM) => parseAmazonReturnEmail({ subject: SUBJECT, authenticatedFromDomain: domainOfFrom(from), body: BODY, html, receivedAt: new Date('2026-01-20T12:00:00Z') });

test('parses the QR image by alt text', () => {
  const r = parse('<p>hi</p><img alt="QR Code Label" src="https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png">');
  assert.equal(r?.qrImageUrl, 'https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png');
});

test('tolerates attribute order, quotes, line wraps and entities', () => {
  const r = parse("<IMG\n  width=100\n  src='https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png?a=1&amp;b=2'\n  ALT = 'qr code'\n/>");
  assert.equal(r?.qrImageUrl, 'https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png?a=1&b=2');
});

test('parses by amazonaws host containing qr when alt is missing', () => {
  assert.equal(parse('<img src="https://trans-qrcode-images-na.s3.amazonaws.com/x.png">')?.qrImageUrl, 'https://trans-qrcode-images-na.s3.amazonaws.com/x.png');
});

test('rejects a non-amazonaws host without a QR alt, and non-https', () => {
  assert.equal(parse('<img src="https://example.com/qr/abc.png">')?.qrImageUrl, null);
  assert.equal(parse('<img alt="QR Code" src="http://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png">')?.qrImageUrl, null);
  assert.equal(parse('<img alt="logo" src="https://attacker.s3.amazonaws.com/logo.png">')?.qrImageUrl, null);
});

const img = (bytes: Uint8Array, type = 'image/png') =>
  new Response(bytes as unknown as BodyInit, { status: 200, headers: { 'content-type': type } });
const GOOD = 'https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png';
const pub: Resolver = async () => ['203.0.113.9'];
const qr = (url: string, f: (u: string, init: { signal: AbortSignal }) => Promise<Response>, resolve: Resolver = pub) => fetchQrImage(url, f as unknown as typeof fetch, resolve);
const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

test('fetch: downloads a good image', async () => {
  const out = await qr(GOOD, async () => img(new Uint8Array([1, 2, 3])));
  assert.deepEqual([...(out ?? [])], [1, 2, 3]);
});

test('fetch: rejects a host outside Amazon without requesting it', async () => {
  let called = false;
  const out = await qr('https://example.com/qr.png', async () => { called = true; return img(new Uint8Array(1)); });
  assert.equal(out, null);
  assert.equal(called, false);
});

test('fetch: follows an Amazon redirect', async () => {
  const ok = await qr(GOOD, async u => (u === GOOD ? redirect('https://trans-qrcode-images-eu.s3.amazonaws.com/q.png') : img(new Uint8Array([9]))));
  assert.deepEqual([...(ok ?? [])], [9]);
});

// Each guard below is checked on the redirect hop AND the first hop, with a mock that would otherwise succeed
// (the target answers with an image), so dropping the guard returns bytes instead of null.
test('fetch: host is re-checked on every hop (first-hop-only check fails this)', async () => {
  const seen: string[] = [];
  const out = await qr(GOOD, async u => { seen.push(u); return u === GOOD ? redirect('https://203.0.113.5/q.png') : img(new Uint8Array([7])); });
  assert.equal(out, null);
  assert.deepEqual(seen, [GOOD]);
  const mid = await qr(GOOD, async u => {
    seen.push(u);
    if (u === GOOD) return redirect('https://trans-qrcode-images-eu.s3.amazonaws.com/1.png');
    if (u === 'https://trans-qrcode-images-eu.s3.amazonaws.com/1.png') return redirect('https://evil.example.com/2.png');
    return img(new Uint8Array([7]));
  });
  assert.equal(mid, null);
  assert.ok(!seen.includes('https://evil.example.com/2.png'));
});

const chain = (n: number) => async (u: string): Promise<Response> => {
  const hop = u === GOOD ? 0 : Number(/\/h(\d+)\.png$/.exec(u)?.[1]);
  return hop >= n ? img(new Uint8Array([5])) : redirect(`https://trans-qrcode-images-eu.s3.amazonaws.com/h${hop + 1}.png`);
};

test('fetch: at most 3 redirects (a cap of 10 fails the 4-redirect case)', async () => {
  assert.deepEqual([...((await qr(GOOD, chain(3))) ?? [])], [5]);
  assert.equal(await qr(GOOD, chain(4)), null);
});

test('fetch: https only, on the first request and on a redirect (dropping the check fails)', async () => {
  let called = 0;
  assert.equal(await qr('http://trans-qrcode-images-na.s3.amazonaws.com/q.png', async () => { called++; return img(new Uint8Array([1])); }), null);
  assert.equal(called, 0);
  const out = await qr(GOOD, async u => (u === GOOD ? redirect('http://trans-qrcode-images-eu.s3.amazonaws.com/q.png') : img(new Uint8Array([1]))));
  assert.equal(out, null);
});

test('fetch: no userinfo in the URL, first request or redirect (dropping the check fails)', async () => {
  let called = 0;
  assert.equal(await qr('https://user:pass@trans-qrcode-images-na.s3.amazonaws.com/q.png', async () => { called++; return img(new Uint8Array([1])); }), null);
  assert.equal(called, 0);
  const out = await qr(GOOD, async u => (u === GOOD ? redirect('https://user:pass@trans-qrcode-images-eu.s3.amazonaws.com/q.png') : img(new Uint8Array([1]))));
  assert.equal(out, null);
});

test('fetch: only port 443', async () => {
  let called = 0;
  const f = async () => { called++; return img(new Uint8Array([1])); };
  assert.equal(await qr('https://trans-qrcode-images-na.s3.amazonaws.com:8443/q.png', f), null);
  assert.equal(called, 0);
  assert.deepEqual([...((await qr('https://trans-qrcode-images-na.s3.amazonaws.com:443/q.png', f)) ?? [])], [1]);
});

test('fetch: a host that resolves to a private address is refused', async () => {
  let called = 0;
  const out = await qr(GOOD, async () => { called++; return img(new Uint8Array([1])); }, async () => ['192.0.2.1', '10.0.0.5']);
  assert.equal(out, null);
  assert.equal(called, 0);
});

test('fetch: gives up after 3 redirects on an endless loop', async () => {
  assert.equal(await qr(GOOD, async () => redirect(GOOD)), null);
});

test('fetch: a request still pending after 10 s is aborted (a 10-minute timeout fails)', async () => {
  assert.ok(QR_TIMEOUT_MS <= 10_000);
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = qr(GOOD, (_u, init) => new Promise<Response>((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new Error('aborted')));
    }));
    await new Promise<void>(r => setImmediate(r));
    mock.timers.tick(10_000);
    const settled = await Promise.race([pending, new Promise<'hung'>(r => setImmediate(() => r('hung')))]);
    assert.equal(settled, null);
  } finally {
    mock.timers.reset();
  }
});

test('fetch: rejects oversize (streamed) and wrong content type', async () => {
  assert.equal(await qr(GOOD, async () => img(new Uint8Array(QR_MAX_BYTES + 1))), null);
  assert.equal(await qr(GOOD, async () => img(new Uint8Array(10), 'text/html')), null);
});

type Row = { rmaId: string; status: string; updatedAt: Date };
function harness(order: LabelOrder, opts: { qr?: boolean; saveStatus?: number; saveJson?: Record<string, unknown> } = {}) {
  const rows: Row[] = [];
  const saved: unknown[] = [];
  const keys = new Set<string>();
  const counts = { fetchQr: 0 };
  const deps: QueueDeps = {
    ordersByNumber: async () => [order],
    hasAttachment: async (_id, key) => keys.has(key),
    hasCommand: async rma => rows.some(r => r.rmaId === rma && ['pending', 'running', 'done'].includes(r.status)),
    createCommand: async p => { rows.push({ rmaId: JSON.parse(p).rmaId, status: 'pending', updatedAt: new Date() }); },
    reapStuck: async () => {
      let n = 0;
      for (const r of rows) if (r.status === 'running' && r.updatedAt < stuckFetchCutoff(new Date())) { r.status = 'failed'; n++; }
      return n;
    },
    fetchQr: async () => { counts.fetchQr++; return opts.qr ? Buffer.from([1, 2, 3]) : null; },
    saveQr: async (_u, body) => {
      saved.push(body);
      const status = opts.saveStatus ?? 200;
      if (status === 200 && opts.saveJson?.saved !== false) keys.add(amazonQrSourceKey('QxTestAbcRRMA')); // what the real save stores
      return { status, json: opts.saveJson ?? { ok: true, saved: status === 200 } };
    },
  };
  return { rows, saved, keys, counts, deps };
}
const email = (qrImageUrl: string | null) => ({
  amazonReturn: { orderNumber: '111-0000001-0000002', contractId: CONTRACT, rmaId: 'QxTestAbcRRMA', labelUrl: 'https://www.amazon.com/x', dropOffBy: null, carrier: null, reason: null, refundSubtotal: null, qrImageUrl },
}) as unknown as ParsedEmailOrder;
const order = (blockedAddressPattern: string | null, darkbloomCategory: string | null): LabelOrder => ({ id: 7, userId: 1, blockedAddressPattern, darkbloomCategory });

test('blocked non-Darkbloom order is skipped (email and extension paths)', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order('TOWN, ST', null), { qr: true });
  const r = await queueAmazonReturnLabelFetches([email(GOOD), email(null)], h.deps);
  assert.deepEqual([r.queued, r.saved, h.rows.length, h.saved.length], [0, 0, 0, 0]);
});

test('blocked Darkbloom order and unblocked order still get labels', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const a = harness(order('TOWN, ST', 'supplies'));
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], a.deps)).queued, 1);
  const b = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], b.deps)).queued, 1);
});

test('QR from the email is saved without the scrape flag', async () => {
  delete process.env.AMAZON_RETURN_LABEL_FETCH;
  const h = harness(order(null, null), { qr: true });
  const r = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.deepEqual([r.saved, r.queued, h.rows.length], [1, 0, 0]);
  assert.equal((h.saved[0] as { parts: { role: string }[] }).parts[0].role, 'qr');
});

test('failed QR download falls back to the extension command, only when the flag is on', async () => {
  delete process.env.AMAZON_RETURN_LABEL_FETCH;
  const off = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], off.deps)).queued, 0);
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const on = harness(order(null, null));
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], on.deps)).queued, 1);
  const badSave = harness(order(null, null), { qr: true, saveStatus: 400 });
  assert.equal((await queueAmazonReturnLabelFetches([email(GOOD)], badSave.deps)).queued, 1);
});

test('a 20-minute running row is reaped and the rma can be re-queued', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null));
  h.rows.push({ rmaId: 'QxTestAbcRRMA', status: 'running', updatedAt: new Date(Date.now() - 20 * 60 * 1000) });
  const r = await queueAmazonReturnLabelFetches([email(null)], h.deps);
  assert.equal(r.queued, 1);
  assert.equal(h.rows[0].status, 'failed');
});

test('a 5-minute running row is left alone', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null));
  h.rows.push({ rmaId: 'QxTestAbcRRMA', status: 'running', updatedAt: new Date(Date.now() - 5 * 60 * 1000) });
  assert.equal((await queueAmazonReturnLabelFetches([email(null)], h.deps)).queued, 0);
});

test('polling three times: one download, then none, and no extension command (the :qr key counts as saved)', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null), { qr: true });
  const first = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.equal(first.saved, 1);
  h.deps.fetchQr = async () => { h.counts.fetchQr++; return null; }; // the link has stopped working
  const second = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  const third = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.deepEqual([second.saved, third.saved, second.queued, third.queued], [0, 0, 0, 0]);
  assert.equal(h.counts.fetchQr, 1);
  assert.equal(h.rows.length, 0);
});

test('the page label key also counts as saved', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null), { qr: true });
  h.keys.add(amazonLabelSourceKey('QxTestAbcRRMA'));
  const r = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.deepEqual([r.saved, r.queued, h.counts.fetchQr], [0, 0, 0]);
});

test('saved counts only when the save says saved: true', async () => {
  process.env.AMAZON_RETURN_LABEL_FETCH = '1';
  const h = harness(order(null, null), { qr: true, saveJson: { ok: true, saved: false } });
  const r = await queueAmazonReturnLabelFetches([email(GOOD)], h.deps);
  assert.equal(r.saved, 0);
  const ex = harness(order(null, null), { qr: true, saveJson: { ok: true, saved: false, reason: 'exists' } });
  const r2 = await queueAmazonReturnLabelFetches([email(GOOD)], ex.deps);
  assert.deepEqual([r2.saved, r2.queued], [0, 0]); // already stored: no scrape either
});

// The reaper's filter, applied to rows the way the database would.
type CmdRow = { type: string; status: string; updatedAt: Date };
const matches = (w: ReturnType<typeof stuckFetchWhere>, r: CmdRow): boolean =>
  r.status === w.status && w.OR.some(o => r.type === o.type && r.updatedAt < o.updatedAt.lt);
const ago = (min: number, now: Date) => new Date(now.getTime() - min * 60_000);

test('reaper: only FETCH_RETURN_LABEL, only running, only past 15 minutes', () => {
  const now = new Date('2026-01-20T12:00:00Z');
  const w = stuckFetchWhere(now);
  const row = (type: string, status: string, min: number): CmdRow => ({ type, status, updatedAt: ago(min, now) });
  assert.equal(matches(w, row(FETCH_RETURN_LABEL, 'running', 20)), true);
  assert.equal(matches(w, row('SOME_OTHER_COMMAND', 'running', 20)), false); // a missing type filter fails this
  assert.equal(matches(w, row(FETCH_RETURN_LABEL, 'running', 12)), false);   // a 10-minute limit fails this
  assert.equal(matches(w, row(FETCH_RETURN_LABEL, 'running', 5)), false);
  assert.equal(matches(w, row(FETCH_RETURN_LABEL, 'pending', 20)), false);
  assert.equal(matches(w, row(FETCH_RETURN_LABEL, 'done', 20)), false);
  // plan2 eGift runs: reaped only past an hour
  assert.equal(matches(w, row('FETCH_AMAZON_EGIFT', 'running', 90)), true);
  assert.equal(matches(w, row('FETCH_AMAZON_EGIFT', 'running', 30)), false);
  assert.equal(matches(w, row('FETCH_AMAZON_EGIFT', 'pending', 90)), false);
  assert.equal(matches(w, row('FETCH_CASHSTAR_EGIFT', 'running', 90)), true);
  assert.equal(matches(w, row('FETCH_CASHSTAR_EGIFT', 'running', 30)), false);
  assert.equal(matches(w, row('FETCH_CASHSTAR_EGIFT', 'pending', 90)), false);
});

const IMG_OK = 'https://trans-qrcode-images-na.s3.amazonaws.com/qr/abc.png';

test('a token containing "qr" in the query does not win over the real QR (both orders)', () => {
  const token = '<img src="https://images.amazon.com/banner.png?X-Amz-Security-Token=abcqrdef">';
  const real = `<img alt="QR Code Label" src="${IMG_OK}">`;
  assert.equal(qrImageUrlFromHtml(token + real), IMG_OK);
  assert.equal(qrImageUrlFromHtml(real + token), IMG_OK);
  assert.equal(qrImageUrlFromHtml(token), null);
});

test('an alt match beats a host/path guess, and a disallowed host with a QR alt is ignored (both orders)', () => {
  const guess = '<img src="https://trans-qrcode-images-na.s3.amazonaws.com/qr/other.png">';
  const real = '<img alt="QR code" src="https://trans-qrcode-images-na.s3.amazonaws.com/label/1.png">';
  assert.equal(qrImageUrlFromHtml(guess + real), 'https://trans-qrcode-images-na.s3.amazonaws.com/label/1.png');
  assert.equal(qrImageUrlFromHtml(real + guess), 'https://trans-qrcode-images-na.s3.amazonaws.com/label/1.png');
  const icon = '<img alt="QR code" src="https://cdn.example.com/icon.png">';
  const good = `<img alt="QR Code Label" src="${IMG_OK}">`;
  assert.equal(qrImageUrlFromHtml(icon + good), IMG_OK);
  assert.equal(qrImageUrlFromHtml(good + icon), IMG_OK);
  assert.equal(qrImageUrlFromHtml(icon), null);
});

test('an out-of-range entity does not throw and decodes to U+FFFD', () => {
  const html = `<img alt="QR Code" src="https://trans-qrcode-images-na.s3.amazonaws.com/qr/a&#99999999;b&#xD800;c.png">`;
  assert.doesNotThrow(() => parse(html));
  assert.equal(parse(html)?.qrImageUrl, new URL('https://trans-qrcode-images-na.s3.amazonaws.com/qr/a\ufffdb\ufffdc.png').href);
});

test('the alt match tolerates line breaks, &nbsp; and hyphens', () => {
  for (const alt of ['QR\n Code', 'QR&nbsp;code', 'QR-Code']) {
    assert.equal(qrImageUrlFromHtml(`<img alt="${alt}" src="https://trans-qrcode-images-na.s3.amazonaws.com/x/1.png">`), 'https://trans-qrcode-images-na.s3.amazonaws.com/x/1.png', alt);
  }
});

test('a ">" inside a quoted attribute does not end the tag', () => {
  assert.equal(qrImageUrlFromHtml(`<img title="a > b" alt="QR Code" src="${IMG_OK}">`), IMG_OK);
  assert.equal(qrImageUrlFromHtml(`<img alt='x>y' src='https://images.amazon.com/x/1.png' data-k="QR Code">`), null);
});

test('only an email from an Amazon sending domain yields a QR', () => {
  const html = `<img alt="QR Code Label" src="${IMG_OK}">`;
  assert.equal(parse(html, 'Amazon <returns@amazon.com>')?.qrImageUrl, IMG_OK);
  assert.equal(parse(html, 'Amazon <no-reply@marketplace.amazon.com>')?.qrImageUrl, IMG_OK);
  assert.equal(parse(html, 'Amazon Returns <returns@amazon.com.example.net>')?.qrImageUrl, null);
  assert.equal(parse(html, '"returns@amazon.com" <spoof@example.net>')?.qrImageUrl, null);
  assert.equal(parse(html, 'Amazon <returns@example.net>')?.qrImageUrl, null);
  assert.equal(parse(html, '')?.qrImageUrl, null);
  assert.equal(isAmazonSender(undefined), false);
});

test('QR bucket is pinned to the na/eu buckets: look-alike bucket names are rejected', () => {
  const at = (src: string) => qrImageUrlFromHtml(`<img src="${src}" alt="QR code">`);
  assert.equal(at('https://trans-qrcode-images-evil-attacker.s3.amazonaws.com/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-nax.s3.amazonaws.com/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-na.s3.amazonaws.com/q.png'), 'https://trans-qrcode-images-na.s3.amazonaws.com/q.png');
  assert.equal(at('https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/q.png'), 'https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/q.png');
  // the -fe bucket does not exist, so anyone could register it
  assert.equal(at('https://trans-qrcode-images-fe.s3.ap-northeast-1.amazonaws.com/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-fe.s3.amazonaws.com/q.png'), null);
});

test('fetch: a redirect from the real bucket to another bucket is refused; amazon.com is refused; between bucket hosts it is followed', async () => {
  const REAL = 'https://trans-qrcode-images-na.s3.amazonaws.com/q.png';
  const seen: string[] = [];
  const bad = await qr(REAL, async u => { seen.push(u); return u === REAL ? redirect('https://attacker.s3.amazonaws.com/q.png') : img(new Uint8Array([7])); });
  assert.equal(bad, null);
  assert.deepEqual(seen, [REAL]);
  const amz: string[] = [];
  const refused = await qr(REAL, async u => { amz.push(u); return u === REAL ? redirect('https://www.amazon.com/q.png') : img(new Uint8Array([8])); });
  assert.equal(refused, null);
  assert.deepEqual(amz, [REAL]);
  assert.equal(await qr('https://images.amazon.com/q.png', async () => img(new Uint8Array([8]))), null);
  const ok2 = await qr(REAL, async u => (u === REAL ? redirect('https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/q.png') : img(new Uint8Array([6]))));
  assert.deepEqual([...(ok2 ?? [])], [6]);
});

test('QR bucket region is pinned: GovCloud and unknown regions are rejected; bare host and the two regions accepted', () => {
  const at = (src: string) => qrImageUrlFromHtml(`<img src="${src}" alt="QR code">`);
  assert.equal(at('https://trans-qrcode-images-na.s3.us-gov-west-1.amazonaws.com/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-na.s3.ap-south-1.amazonaws.com/q.png'), null);
  assert.equal(at('https://trans-qrcode-images-na.s3.amazonaws.com/q.png'), 'https://trans-qrcode-images-na.s3.amazonaws.com/q.png');
  assert.equal(at('https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/q.png'), 'https://trans-qrcode-images-na.s3.us-east-1.amazonaws.com/q.png');
  assert.equal(at('https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/q.png'), 'https://trans-qrcode-images-eu.s3.eu-west-1.amazonaws.com/q.png');
});

test('requeue: a fetch that failed on the page blocks the email import (allowing it looped every poll)', () => {
  const pageFail = { status: 'failed', result: JSON.stringify({ error: 'label-image-not-found at qr' }) };
  assert.equal(blocksRequeue([pageFail]), true);
  assert.equal(blocksRequeue([{ status: 'failed', result: null }]), true, 'a failure with no result also blocks');
  assert.equal(blocksRequeue([{ status: 'failed', result: 'not json' }]), true);
});

test('requeue: only a reaped timeout may be queued again, up to the cap', () => {
  const reaped = { status: 'failed', result: JSON.stringify({ error: 'timed out' }) };
  assert.equal(blocksRequeue([]), false, 'nothing queued yet');
  assert.equal(blocksRequeue([reaped]), false, 'the browser died mid-run: queue again');
  assert.equal(blocksRequeue(Array.from({ length: FETCH_RETURN_LABEL_MAX_QUEUED - 1 }, () => reaped)), false);
  assert.equal(blocksRequeue(Array.from({ length: FETCH_RETURN_LABEL_MAX_QUEUED }, () => reaped)), true, 'cap reached');
  assert.equal(FETCH_RETURN_LABEL_MAX_QUEUED, 3);
});

test('requeue: a waiting, running, done or cancelled command blocks', () => {
  for (const status of ['pending', 'running', 'done', 'cancelled']) assert.equal(blocksRequeue([{ status, result: null }]), true, status);
  const reaped = { status: 'failed', result: JSON.stringify({ error: 'timed out' }) };
  assert.equal(blocksRequeue([reaped, { status: 'done', result: null }]), true, 'any blocking row wins');
});
