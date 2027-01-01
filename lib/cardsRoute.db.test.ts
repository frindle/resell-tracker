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
