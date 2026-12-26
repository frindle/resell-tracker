// GET /api/orders with a long order list, through the real route handler on a real SQLite file. At 995 orders the list
// used to fail with a 500: Prisma could not split the order ids of a nested `take`, and assumed SQLite's old 999 limit.
// Run with `npm run test:orders-route-db` (stubs next/headers; see lib/books/testsupport).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'orders-route-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.SESSION_SECRET;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { calcStats } = await import('./analytics.ts');
const { STATS_ORDER_SELECT } = await import('./statsSelect.ts');
const { GET } = await import('../app/api/orders/route.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

type Row = { id: number; orderNumber: string; attachments: { id: number; sourceKey: string }[]; _count: { attachments: number }; cardId?: number; card: unknown; buyer: unknown; commitOverLink: unknown };
const fetchList = async (userId: number, query: string) => {
  (globalThis as { __testCookies?: Record<string, string> }).__testCookies = { resell_uid: String(userId) };
  const { NextRequest } = await import('next/server');
  const res = await GET(new NextRequest(`http://internal.invalid/api/orders${query}`));
  assert.equal(res.status, 200, (await res.clone().text()).slice(0, 300));
  return { body: await res.json(), total: res.headers.get('x-total-count') };
};

let seq = 0;
/** A profile with n orders; the first has two return labels and three attachments. */
async function profile(n: number) {
  const userId = (await prisma.user.create({ data: { name: `orders-route-${++seq}` } })).id;
  const card = await prisma.creditCard.create({ data: { name: `Card ${seq}`, rewardsRate: 2 } });
  const buyer = await prisma.buyer.create({ data: { name: `Group ${seq}` } });
  const day = Date.UTC(2026, 0, 1);
  for (let i = 0; i < n; i += 500) {
    await prisma.order.createMany({ data: Array.from({ length: Math.min(500, n - i) }, (_, k) => ({
      userId, platform: 'Amazon', orderNumber: `L-${i + k}`, orderDate: new Date(day), createdAt: new Date(day + (i + k) * 1000), cost: 10, salePrice: 11, cardId: card.id, buyerId: buyer.id,
    })) });
  }
  const first = await prisma.order.findFirstOrThrow({ where: { userId, orderNumber: 'L-0' } });
  await prisma.orderAttachment.createMany({ data: ['return-label:1', 'email-label:2', 'receipt:3'].map(sourceKey => ({
    orderId: first.id, userId, filename: `${sourceKey.replace(':', '-')}.pdf`, originalName: 'a.pdf', mimeType: 'application/pdf', sourceKey,
  })) });
  return { userId, firstId: first.id };
}

for (const n of [994, 995, 10_000]) {
  test(`${n} orders: every one comes back, in both shapes`, async () => {
    const { userId, firstId } = await profile(n);
    const page = await fetchList(userId, '?all=1&withCards=1');
    assert.equal(page.total, String(n));
    const rows = page.body.orders as Row[];
    assert.equal(rows.length, n);
    assert.equal(new Set(rows.map(o => o.id)).size, n);
    assert.equal(rows[0].orderNumber, `L-${n - 1}`); // newest first
    const first = rows.find(o => o.id === firstId)!;
    assert.equal(first.attachments.length, 1);
    assert.equal(first._count.attachments, 3);
    const plain = (await fetchList(userId, '?all=1')).body as Row[];
    assert.equal(plain.length, n);
    assert.equal(plain.find(o => o.id === firstId)!.attachments.length, 1);
    // The plain list (the extension, Sort & Assign) keeps the full order with its card and buyer.
    assert.ok(plain[0].cardId && plain[0].card && plain[0].buyer);
    assert.equal(((await fetchList(userId, '')).body as Row[]).length, Math.min(n, 1000));
  });
}

test('queries Prisma cannot split run on more ids than its default limit', async () => {
  const { userId } = await profile(2000);
  const ids = (await prisma.order.findMany({ where: { userId }, select: { id: true } })).map(o => o.id);
  assert.equal(await prisma.order.count({ where: { id: { in: ids } } }), 2000);
  assert.equal((await prisma.order.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, take: 5 })).length, 5);
  assert.equal(await prisma.$transaction(tx => tx.order.count({ where: { id: { in: ids } } })), 2000);
});

test('dashboard and analytics figures come from one select: a short pay and a paid claim both count', async () => {
  const userId = (await prisma.user.create({ data: { name: `orders-route-${++seq}` } })).id;
  const o = { userId, platform: 'Amazon', orderDate: new Date(Date.UTC(2026, 0, 1)) };
  await prisma.order.create({ data: { ...o, cost: 100, salePrice: 120, bgShortPaid: 5 } });
  await prisma.order.create({ data: { ...o, cost: 500, lost: true, bgClaimPaidAmount: 520 } });
  const s = calcStats(await prisma.order.findMany({ where: { userId }, select: STATS_ORDER_SELECT }));
  assert.equal(s.revenue, 115 + 520);
  assert.equal(s.profit, 15 + 20);
  // Neither page keeps its own list of fields: the dashboard's lacked bgShortPaid.
  for (const f of ['../app/page.tsx', '../app/api/analytics/route.ts']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /select: STATS_ORDER_SELECT/, f);
    assert.doesNotMatch(src, /amexOfferPoints: true/, f);
  }
});
