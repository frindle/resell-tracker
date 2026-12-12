// DB-level test of lib/bloomPaymentService.ts against a real SQLite file. Invented data only.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'bloom-payment-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
delete process.env.BLOOM_LEDGER_URL;
delete process.env.OWNER_USER_ID;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { runBloomPayments, loadPaymentView, addBloomRequest } = await import('./bloomPaymentService.ts');

after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('a deposit posted before the books go live still marks its request sent, and is used once', async () => {
  const userId = (await prisma.user.create({ data: { name: 'owner' } })).id;
  const acct = await prisma.bankAccount.create({ data: { userId, provider: 'ofx', providerAccountId: 'ofx:test', name: 'Checking' } });
  const deposit = async (id: string, date: string, cents: number) => {
    const t = await prisma.bankTransaction.create({ data: { userId, bankAccountId: acct.id, providerTxnId: id, postedDate: date, amountCents: cents, description: 'Acme payout', source: 'ofx' } });
    await prisma.bankMatch.create({ data: { userId, txnId: t.id, kind: 'darkbloom', amountCents: cents } });
  };
  await deposit('d1', '2026-03-12', 50_000);   // before the 2027-01-01 default go-live
  await addBloomRequest(userId, { requestedAt: '2026-03-11', requestedCents: 50_000 });
  await addBloomRequest(userId, { requestedAt: '2026-03-11', requestedCents: 50_000 }); // same amount: must not reuse the deposit
  await runBloomPayments(userId);
  const reqs = (await loadPaymentView(userId)).requests;
  assert.equal(reqs.filter(r => r.status === 'sent').length, 1);
  assert.equal(reqs.find(r => r.status === 'sent')!.sentDate, '2026-03-12');
  assert.equal(reqs.filter(r => r.status === 'flagged').length, 1);
});
