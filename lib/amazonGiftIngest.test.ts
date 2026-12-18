import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAmazonGiftMail, orderFromConfirmations, ingestAmazonGifts, type AmazonGiftDeps, type AmazonGiftMail } from './amazonGiftIngest.ts';

// Synthetic fixtures only: made-up sender, ids and order numbers.
const GC = 'https://www.amazon.com/gc/n/TESTID0001';
const ORDER = '114-0000001-0000001';
const AT = '2026-12-14T18:00:00.000Z';
const giftMail = (brand = 'Chipotle', amount = '50.00', id = 'TESTID0001') => ({
  from: 'Amazon Gift Cards <gc@gift-cards.amazon.com>', subject: `Alex Sent You a Gift Card for ${brand}`, at: AT,
  html: `<a href="https://www.amazon.com/gc/n/${id}?ref=x&amp;y=1">View your gift card</a>`,
  text: `Great News! Alex sent you a $${amount} gift card for ${brand} https://www.amazon.com/gc/n/${id}\nHope you enjoy this gift card! $${amount}\nFor security purposes, log into your Amazon account`,
});
const sentMail = (lines: string[] = ['1 Chipotle eGift Card\n$50.00 each']) => ({
  from: 'Amazon <store-news@amazon.com>', subject: 'Your Gift Cards were sent!', at: '2026-12-14T17:57:00.000Z',
  html: `<a href="https://www.amazon.com/gp/css/summary/edit.html?orderID=${ORDER}&amp;ref=x">Order details</a>`,
  text: `${lines.join('\n')}\nSend to: Alex`,
});

test('gift email: brand from the subject, face value and normalised link', () => {
  assert.deepEqual(parseAmazonGiftMail(giftMail('Under Armour', '25.00')), { kind: 'gift', brand: 'Under Armour', amount: 25, link: GC, at: AT });
  assert.equal(parseAmazonGiftMail({ ...giftMail(), html: '', text: 'no link here $50.00' }), null);
  assert.equal(parseAmazonGiftMail({ ...giftMail(), from: 'x@example.test' }), null);
});

test('escalated sample #569: "<w> sent you a <w> card for <w>" still parses, and a normal "gift card for" mail is unchanged', () => {
  const sample = readFileSync(new URL('./fixtures/escalations/c5709273ace1-triage-amazon-c5709273.txt', import.meta.url), 'utf8');
  const shape = /^Subject:\s*(.+)$/m.exec(sample)?.[1] ?? '';
  assert.equal(shape, '<w> sent you a <w> card for <w>');
  const words = ['Alex', 'Chipotle', 'Chipotle'];
  const subject = shape.replace(/<w>/g, () => words.shift()!);
  assert.deepEqual(parseAmazonGiftMail({ ...giftMail(), subject }), { kind: 'gift', brand: 'Chipotle', amount: 50, link: GC, at: AT });
  assert.deepEqual(parseAmazonGiftMail(giftMail()), { kind: 'gift', brand: 'Chipotle', amount: 50, link: GC, at: AT });
});

test('confirmation: order number and one item per card', () => {
  const m = parseAmazonGiftMail(sentMail(['2 Chipotle eGift Card $50.00 each', '1 Under Armour eGift Card $25.00 each']));
  assert.equal(m?.kind === 'sent' && m.orderNumber, ORDER);
  assert.deepEqual(m?.kind === 'sent' && m.items.map(i => `${i.brand}:${i.amount}`), ['Chipotle:50', 'Chipotle:50', 'Under Armour:25']);
  assert.equal(parseAmazonGiftMail({ ...sentMail(), subject: 'Your order has shipped' }), null);
});

const sent = parseAmazonGiftMail(sentMail()) as Extract<AmazonGiftMail, { kind: 'sent' }>;
const gift = parseAmazonGiftMail(giftMail()) as Extract<AmazonGiftMail, { kind: 'gift' }>;

test('matching: confirmation by brand, amount and time; else none', () => {
  assert.equal(orderFromConfirmations(gift, [sent]), ORDER);
  assert.equal(orderFromConfirmations({ ...gift, amount: 25 }, [sent]), null);
  assert.equal(orderFromConfirmations({ ...gift, brand: 'Under Armour' }, [sent]), null);
  assert.equal(orderFromConfirmations({ ...gift, at: '2026-12-14T19:00:00.000Z' }, [sent]), null);
  assert.equal(orderFromConfirmations(gift, [sent, { ...sent, orderNumber: '114-0000002-0000002' }]), 'ambiguous');
});

function mk(o: { byNumber?: { id: number; userId: number | null }[]; byBrand?: { id: number; userId: number | null }[]; status?: string; open?: boolean } = {}) {
  const log: string[] = [];
  const deps: AmazonGiftDeps = {
    findAmazonOrders: async n => { log.push(`order:${n}`); return o.byNumber ?? [{ id: 5, userId: 1 }]; },
    findOrdersByBrandAmount: async (b, a) => { log.push(`brand:${b}:${a}`); return o.byBrand ?? []; },
    storeCard: async (_o, b, a) => { log.push(`card:${b}:${a}`); return { status: o.status ?? 'pending' }; },
    hasPendingScrape: async () => !!o.open,
    queueScrape: async id => { log.push(`queue:${id}`); },
  };
  return { deps, log };
}

test('confirmed gift: pending card with brand and value, one scrape per order', async () => {
  const { deps, log } = mk();
  const two = { ...gift, link: 'https://www.amazon.com/gc/n/TESTID0002' };
  assert.deepEqual(await ingestAmazonGifts([sent, gift, two], deps), { seen: 2, noMatch: 0, ambiguous: 0, queued: 1, skipped: 1, failed: 0 });
  assert.deepEqual(log, [`order:${ORDER}`, 'card:Chipotle:50', 'queue:5', `order:${ORDER}`, 'card:Chipotle:50']);
});

test('no confirmation: brand plus amount plus window, exactly one order', async () => {
  const one = mk({ byBrand: [{ id: 6, userId: 1 }] });
  assert.equal((await ingestAmazonGifts([gift], one.deps)).queued, 1);
  assert.ok(one.log.includes('brand:Chipotle:50') && one.log.includes('queue:6'));
  assert.equal((await ingestAmazonGifts([gift], mk().deps)).noMatch, 1);
  const two = mk({ byBrand: [{ id: 6, userId: 1 }, { id: 7, userId: 1 }] });
  assert.equal((await ingestAmazonGifts([gift], two.deps)).ambiguous, 1);
  assert.ok(!two.log.some(l => l.startsWith('card')));
});

test('no queue when captured, failed or already pending; another user is no match; errors are counted not echoed', async () => {
  for (const o of [{ status: 'captured' }, { status: 'failed' }, { open: true }]) {
    const { deps, log } = mk(o);
    assert.equal((await ingestAmazonGifts([sent, gift], deps)).skipped, 1);
    assert.ok(!log.some(l => l.startsWith('queue')));
  }
  assert.equal((await ingestAmazonGifts([sent, gift], mk().deps, { userId: 2 })).noMatch, 1);
  const { deps } = mk();
  deps.storeCard = async () => { throw new Error(GC); };
  assert.equal((await ingestAmazonGifts([sent, gift], deps)).failed, 1);
});
