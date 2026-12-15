import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureLinkCard, brandFromTitle, type CardTx } from './mgcpLinkCard.ts';

function fakeTx(existing: number[]) {
  const made: Record<string, unknown>[] = [];
  const tx: CardTx = {
    giftCard: {
      findUnique: async ({ where }) => (existing.includes(where.id) ? { id: where.id } : null),
      create: async ({ data }) => { made.push(data); return { id: 900 + made.length }; },
    },
    order: { findUnique: async () => ({ itemDescription: 'Instacart eGift Card', cost: 50 }) },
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
  assert.equal(made[0].value, 50);
  assert.equal(made[0].cardNumber, '');
  assert.ok(made[0].codeSource, 'pending card keeps its CardCenter hold');
});

test('a capture onto a deleted card creates it filled and released', async () => {
  const { tx, made } = fakeTx([]);
  await ensureLinkCard(tx, 1190, 317, { cardNumber: '1234', pin: null });
  assert.equal(made[0].cardNumber, '1234');
  assert.equal(made[0].codeSource, null);
});

test('brand comes from the order title', () => {
  assert.equal(brandFromTitle('Under Armour eGift Card'), 'Under Armour');
  assert.equal(brandFromTitle(null), 'Gift card');
});
