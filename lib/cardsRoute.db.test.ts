// GET /api/cards: a card's spending this year counts by the charge, not by the order date. All data is made up.
// Run with `npm run test:orders-route-db` (stubs next/headers).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'cards-route-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { laDay, addDays } = await import('./books/dates.ts');
const { GET } = await import('../app/api/cards/route.ts');
const { PATCH } = await import('../app/api/cards/[id]/route.ts');
const { cardsNewlyOver } = await import('./cardSpendDb.ts');
const { BUY_TODAY_KEY } = await import('./buyToday/prefs.ts');
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('orders count in the year of their charge', async () => {
  const today = laDay(new Date()), year = Number(today.slice(0, 4));
  const userId = (await prisma.user.create({ data: { name: 'one' } })).id;
  const cardId = (await prisma.creditCard.create({ data: { userId, name: 'Made-up card' } })).id;
  const bankAccountId = (await prisma.bankAccount.create({ data: { userId, name: 'Made-up card', kind: 'credit', provider: 'ofx', providerAccountId: 'x' } as never })).id;
  const lastYear = new Date(`${year - 1}-12-20T20:00:00Z`);
  const order = (cost: number, more = {}) => prisma.order.create({ data: { userId, platform: 'MINESHOP', orderDate: lastYear, cost, cardId, ...more } });
  const charge = async (refId: number, postedDate: string) => prisma.bankTransaction.create({ data: {
    userId, bankAccountId, providerTxnId: `t${refId}`, postedDate, amountCents: -100, description: 'MINESHOP', source: 'ofx',
    links: { create: { userId, kind: 'order_charge', refId, amountCents: 100 } },
  } });
  await charge((await order(1)).id, `${year}-01-01`);         // placed last year, charged this year
  await charge((await order(10)).id, `${year - 1}-12-21`);    // charged last year
  await order(100, { expectedDeliveryEnd: new Date(`${addDays(today, 9)}T00:00:00Z`) }); // not charged yet
  await order(1000);                                          // nothing known: the order date
  await order(10000, { orderDate: new Date(), cancelled: true });
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(userId) };
  const cards = await (await GET(new Request('http://internal.invalid/api/cards'))).json();
  assert.deepEqual(cards.map((c: { currentSpend: number }) => c.currentSpend), [101]);
});

test('with a bank feed every charge counts, and passing the yearly limit is flagged', async () => {
  const today = laDay(new Date()), year = Number(today.slice(0, 4)), jan = `${year}-01-01`;
  const userId = (await prisma.user.create({ data: { name: 'two' } })).id;
  const cardId = (await prisma.creditCard.create({ data: { userId, name: 'Fed card' } })).id;
  const bankAccountId = (await prisma.bankAccount.create({ data: { userId, name: 'Fed card', kind: 'credit', provider: 'ofx', providerAccountId: 'y', creditCardId: cardId } })).id;
  let n = 0;
  const row = (amountCents: number, postedDate: string, description = 'MINESHOP', link?: { kind: string; refId?: number; note?: string }) => prisma.bankTransaction.create({ data: {
    userId, bankAccountId, providerTxnId: `r${n++}`, postedDate, amountCents, description, source: 'ofx',
    ...(link && { links: { create: { userId, amountCents: Math.abs(amountCents), refId: 0, ...link } } }),
  } });
  await row(-500, `${year - 1}-11-02`);                                   // last year: shows the feed reaches back far enough
  await row(-9000, jan);                                                  // no order behind it
  await row(2000, jan, 'MINESHOP REFUND');
  await row(5000, jan, 'MOBILE PAYMENT - THANK YOU');                     // a payment is not a refund
  await row(4000, jan, 'ONLINE', { kind: 'transfer' });
  await row(-7777, jan, 'MINESHOP', { kind: 'ignore', note: 'duplicate' });
  const order = await prisma.order.create({ data: { userId, platform: 'MINESHOP', orderDate: new Date(), cost: 20, cardId } });
  await row(-2000, jan, 'MINESHOP', { kind: 'order_charge', refId: order.id }); // counted once
  await prisma.order.create({ data: { userId, platform: 'MINESHOP', orderDate: new Date(), cost: 15, cardId, expectedDeliveryEnd: new Date(`${addDays(today, 5)}T00:00:00Z`) } });
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(userId) };
  const card = async () => (await (await GET(new Request('http://internal.invalid/api/cards'))).json())[0];
  const limit = (amount: number) => prisma.setting.upsert({
    where: { userId_key: { userId, key: BUY_TODAY_KEY } }, update: { value: JSON.stringify({ cards: { [cardId]: { caps: [{ store: '', period: 'year', amount, rateAfter: 1 }] } } }) },
    create: { userId, key: BUY_TODAY_KEY, value: JSON.stringify({ cards: { [cardId]: { caps: [{ store: '', period: 'year', amount, rateAfter: 1 }] } } }) },
  });
  let c = await card();
  assert.equal(c.currentSpend, 105);
  assert.equal(c.yearLimit, null);
  await limit(105); c = await card();
  assert.deepEqual([c.yearLimit, c.overSince], [{ amount: 105, rateAfter: 1 }, null]);
  assert.equal(await cardsNewlyOver(userId), 0);
  await limit(100); c = await card();
  assert.equal(c.overSince, today, 'the order still to be charged takes it over');
  assert.equal(await cardsNewlyOver(userId), 1);
});

test('a closed card leaves the lists and can be reopened', async () => {
  const userId = (await prisma.user.create({ data: { name: 'three' } })).id, id = (await prisma.creditCard.create({ data: { userId, name: 'Old card' } })).id;
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(userId) };
  const patch = async (closed: unknown, card = id) => (await PATCH(new Request('http://internal.invalid/x', { method: 'PATCH', body: JSON.stringify({ closed }) }) as never, { params: Promise.resolve({ id: String(card) }) })).status;
  const names = async (q = '') => (await (await GET(new Request(`http://internal.invalid/api/cards${q}`))).json()).map((c: { name: string }) => c.name);
  assert.deepEqual([await patch('yes'), await patch(true, 9999), await patch(true)], [400, 404, 200]);
  assert.deepEqual([await names(), await names('?closed=1')], [[], ['Old card']]);
  assert.equal(await patch(false), 200);
  assert.deepEqual([await names(), await names('?closed=1')], [['Old card'], []]);
});
