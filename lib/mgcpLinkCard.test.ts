import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureLinkCard, brandFromTitle, valueFromTitle, type CardTx } from './mgcpLinkCard.ts';

function fakeTx(existing: number[], siblingValues: number[] = [], title = 'Instacart eGift Card') {
  const made: Record<string, unknown>[] = [];
  const tx: CardTx = {
    giftCard: {
      findUnique: async ({ where }) => (existing.includes(where.id) ? { id: where.id } : null),
      findMany: async () => [...new Set(siblingValues.filter(v => v > 0))].map(value => ({ value })),
      create: async ({ data }) => { made.push(data); return { id: 900 + made.length }; },
    },
    order: { findUnique: async () => ({ itemDescription: title }) },
  };
  return { tx, made };
}

test('an existing card is kept, nothing is created', async () => {
  const { tx, made } = fakeTx([7]);
  assert.deepEqual(await ensureLinkCard(tx, 1, 7), { id: 7, created: false });
  assert.equal(made.length, 0);
});

test('a deleted card is made again as a pending card from the order', async () => {
  const { tx, made } = fakeTx([]);
  const r = await ensureLinkCard(tx, 1195, 316);
  assert.equal(r.created, true);
  assert.equal(made.length, 1);
  assert.equal(made[0].merchant, 'Instacart');
  assert.equal(made[0].value, 0, 'order.cost is the whole order, never a card value');
  assert.equal(made[0].cardNumber, '');
  assert.ok(made[0].codeSource, 'pending card keeps its CardCenter hold');
});

test('a capture onto a deleted card creates it filled but still on hold until its value is read', async () => {
  const { tx, made } = fakeTx([]);
  await ensureLinkCard(tx, 1190, 317, { cardNumber: '1234', pin: null });
  assert.equal(made[0].cardNumber, '1234');
  assert.equal(made[0].value, 0);
  assert.ok(made[0].codeSource);
});

test("a rebuilt card takes the face value the order's other cards share", async () => {
  const { tx, made } = fakeTx([], [100, 100, 0]);
  await ensureLinkCard(tx, 1195, 408);
  assert.equal(made[0].value, 100);
  assert.ok(made[0].codeSource, 'still on hold until its own image is read');
});

test('other cards at different values leave a rebuilt card at 0', async () => {
  const { tx, made } = fakeTx([], [50, 100]);
  await ensureLinkCard(tx, 1195, 409);
  assert.equal(made[0].value, 0);
});

test('brand comes from the order title', () => {
  assert.equal(brandFromTitle('Under Armour eGift Card'), 'Under Armour');
  assert.equal(brandFromTitle(null), 'Gift card');
});

test('a deleted CashStar card is made again at the face value in its order title', async () => {
  const { tx, made } = fakeTx([], [], 'Best Buy eGift Card $500');
  await ensureLinkCard(tx, 1200, 410);
  assert.equal(made[0].merchant, 'Best Buy');
  assert.equal(made[0].value, 500);
  assert.ok(made[0].codeSource, 'still on hold until its code is read');
});

test('the title value is used only when the title names exactly one amount', () => {
  assert.equal(valueFromTitle('Best Buy eGift Card $500'), 500);
  assert.equal(valueFromTitle('Apple Gift Card $1,000.00'), 1000);
  assert.equal(valueFromTitle('Target $50 eGift x 4 ($50 each)'), 50);
  assert.equal(valueFromTitle('$500 card for $475'), 0);
  assert.equal(valueFromTitle('Instacart eGift Card'), 0);
  assert.equal(valueFromTitle(null), 0);
});
