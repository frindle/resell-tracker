// DB-level: two overlapping salePrice additions both land. Run with `npm run test:sale-price-db`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'saleprice-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { salePriceUpdate } = await import('./salePriceUpdate.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('a prior submission with no price yet starts from 0', async () => {
  const user = await prisma.user.create({ data: { name: `sale ${Math.random()}` } });
  const o = await prisma.order.create({ data: { userId: user.id, platform: 'Acme', orderNumber: 'S2', orderDate: new Date('2027-01-10T12:00:00Z'), cost: 10 } });
  await prisma.order.updateMany({ where: { id: o.id }, data: { salePrice: await salePriceUpdate(o.id, true, 40) } });
  assert.equal((await prisma.order.findUnique({ where: { id: o.id } }))?.salePrice, 40);
});

test('first submit sets, overlapping later submits add', async () => {
  const user = await prisma.user.create({ data: { name: `sale ${Math.random()}` } });
  const o = await prisma.order.create({ data: { userId: user.id, platform: 'Acme', orderNumber: 'S1', orderDate: new Date('2027-01-10T12:00:00Z'), cost: 10 } });
  const upd = async (hasPrior: boolean, amount: number) => prisma.order.updateMany({ where: { id: o.id, locked: false }, data: { salePrice: await salePriceUpdate(o.id, hasPrior, amount) } });
  await upd(false, 100);
  await Promise.all([upd(true, 25), upd(true, 50)]);
  assert.equal((await prisma.order.findUnique({ where: { id: o.id } }))?.salePrice, 175);
});
