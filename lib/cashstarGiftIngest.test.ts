import test from 'node:test';
import assert from 'node:assert/strict';
import { ingestCashstarGifts, nearestOrder, cashstarItem, type CashstarGiftDeps, type CashstarItem, type CashstarOrder } from './cashstarGiftIngest.ts';

const LINK = 'https://bestbuy.cashstar.com/gift-card/view/FAKETOKEN0001/';
const T = new Date('2026-01-15T05:00:00Z');
const at = (s: number) => new Date(T.getTime() + s * 1000);
const receipt = (owner: number | null = 1, orderNumber = 'ABCDEF123456'): CashstarItem => ({ owner, mail: { kind: 'receipt', orderNumber, face: 100, paid: 95, at: T.toISOString() } });
const delivery = (owner: number | null = 1): CashstarItem => ({ owner, mail: { kind: 'delivery', link: LINK, face: 100, paid: 95, at: at(6).toISOString(), to: 'buyer@example.com' } });

function mk(o: { cands?: CashstarOrder[]; stored?: boolean; existing?: boolean; throws?: boolean; receiptThrows?: boolean } = {}) {
  const log = { created: [] as string[], cards: [] as [number, number][], receipts: [] as string[], windows: [] as { from: Date; to: Date }[], emails: [] as [number, string, string][] };
  const deps: CashstarGiftDeps = {
    orderExists: async () => !!o.existing || log.created.length > 0,
    createOrder: async (_u, x) => { if (o.throws) throw new Error(LINK); log.created.push(x.orderNumber); },
    linkStored: async () => !!o.stored,
    candidates: async (_u, q) => { log.windows.push(q); return o.cands ?? []; },
    storeCard: async (id, face) => { log.cards.push([id, face]); },
    saveEmail: async (u, link, email) => { log.emails.push([u, link, email]); },
    saveReceipt: async (_u, n, load) => { if (o.receiptThrows) throw new Error(LINK); if (!(await load())) return false; log.receipts.push(n); return true; },
  };
  return { deps, log };
}

test('item text is the money format the face pairs on', () => assert.equal(cashstarItem(100), 'Best Buy eGift Card $100.00'));

test('a receipt creates one order, and a second run creates none', async () => {
  const { deps, log } = mk();
  const c1 = await ingestCashstarGifts([receipt()], deps);
  const c2 = await ingestCashstarGifts([receipt()], deps);
  assert.deepEqual([c1.created, c2.created, log.created.length], [1, 0, 1]);
});

test('an existing order is left alone', async () => {
  const { deps, log } = mk({ existing: true });
  assert.equal((await ingestCashstarGifts([receipt()], deps)).created, 0);
  assert.equal(log.created.length, 0);
});

test('mail that is not this user\'s is counted and skipped', async () => {
  const { deps, log } = mk({ cands: [{ id: 1, orderedAt: T }] });
  const c = await ingestCashstarGifts([receipt(null), receipt(2), delivery(null), delivery(2)], deps, { userId: 1 });
  assert.equal(c.notMine, 4);
  assert.deepEqual([log.created.length, log.cards.length, log.windows.length], [0, 0, 0]);
});

test('a delivery pairs with the one candidate, in the 15 minute before / 5 minute after window', async () => {
  const { deps, log } = mk({ cands: [{ id: 7, orderedAt: T }] });
  const c = await ingestCashstarGifts([delivery()], deps);
  assert.deepEqual(log.cards, [[7, 100]]);
  assert.equal(c.stored, 1);
  const d = at(6).getTime();
  assert.deepEqual([log.windows[0].from.getTime(), log.windows[0].to.getTime()], [d - 15 * 60_000, d + 5 * 60_000]);
});

test('two candidates: the nearest wins; an exact tie or none is noMatch', async () => {
  const near = mk({ cands: [{ id: 1, orderedAt: at(-600) }, { id: 2, orderedAt: at(1) }] });
  await ingestCashstarGifts([delivery()], near.deps);
  assert.deepEqual(near.log.cards, [[2, 100]]);
  const tie = mk({ cands: [{ id: 1, orderedAt: at(-4) }, { id: 2, orderedAt: at(16) }] });
  assert.equal((await ingestCashstarGifts([delivery()], tie.deps)).noMatch, 1);
  assert.equal(tie.log.cards.length, 0);
  const none = mk();
  assert.equal((await ingestCashstarGifts([delivery()], none.deps)).noMatch, 1);
  assert.equal(nearestOrder([], T), null);
});

test('a stored link is skipped even when another identical order exists', async () => {
  const { deps, log } = mk({ stored: true, cands: [{ id: 9, orderedAt: T }] });
  const c = await ingestCashstarGifts([delivery()], deps);
  assert.deepEqual([c.alreadyStored, c.stored, log.cards.length, log.windows.length], [1, 0, 0, 0]);
});

test('receipts run before deliveries; a failure is counted and never carries the link', async () => {
  const { deps } = mk({ throws: true });
  const c = await ingestCashstarGifts([delivery(), receipt()], deps);
  assert.equal(c.failed, 1);
  assert.ok(!JSON.stringify(c).includes('cashstar'));
});

const raw = async () => Buffer.from('x');
const withRaw = (it: CashstarItem): CashstarItem => ({ ...it, loadRaw: raw });

test('the receipt is saved for a new order and for an order made on an earlier sync', async () => {
  const fresh = mk();
  const c1 = await ingestCashstarGifts([withRaw(receipt())], fresh.deps);
  assert.deepEqual([c1.created, c1.receiptsSaved, fresh.log.receipts], [1, 1, ['ABCDEF123456']]);
  const old = mk({ existing: true });
  const c2 = await ingestCashstarGifts([withRaw(receipt())], old.deps);
  assert.deepEqual([c2.created, c2.receiptsSaved, old.log.receipts], [0, 1, ['ABCDEF123456']]);
});

test('without a loader nothing is saved; mail that is not this user\'s saves nothing', async () => {
  const a = mk();
  assert.equal((await ingestCashstarGifts([receipt()], a.deps)).receiptsSaved, 0);
  const b = mk();
  await ingestCashstarGifts([withRaw(receipt(2))], b.deps, { userId: 1 });
  assert.equal(b.log.receipts.length, 0);
});

test('a receipt save error is its own count: the order is still made and the delivery still pairs', async () => {
  const { deps, log } = mk({ receiptThrows: true, cands: [{ id: 7, orderedAt: T }] });
  const c = await ingestCashstarGifts([withRaw(receipt()), delivery()], deps);
  assert.deepEqual([c.created, c.receiptFailed, c.failed, c.stored], [1, 1, 0, 1]);
  assert.deepEqual(log.cards, [[7, 100]]);
  assert.ok(!JSON.stringify(c).includes('cashstar'));
});

test('an order that cannot be created gets no receipt', async () => {
  const { deps, log } = mk({ throws: true });
  const c = await ingestCashstarGifts([withRaw(receipt())], deps);
  assert.deepEqual([c.failed, c.receiptsSaved, log.receipts.length], [1, 0, 0]);
});

test('the address the card was sent to is kept for a new card and for one already stored, and for nobody else\'s mail', async () => {
  for (const [o, want] of [[{ cands: [{ id: 1, orderedAt: T }] }, 1], [{ stored: true }, 1], [{}, 0]] as const) {
    const { deps, log } = mk({ ...o, cands: 'cands' in o ? [...o.cands] : [] });
    await ingestCashstarGifts([delivery()], deps, { userId: 1 });
    assert.deepEqual(log.emails, want ? [[1, LINK, 'buyer@example.com']] : []);
  }
  const { deps, log } = mk({ stored: true });
  await ingestCashstarGifts([delivery(2)], deps, { userId: 1 });
  assert.equal(log.emails.length, 0);
});
