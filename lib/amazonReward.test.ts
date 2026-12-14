import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmazonReward, applyAmazonRewards, type AmazonReward } from './amazonReward.ts';
import { parseOrderEmail } from './emailParse.ts';
import { planAutoImport, type PlanContext } from './emailAutoImportPlan.ts';
import type { ParsedEmailOrder } from './emailMessage.ts';
import { orderPnl } from './orderPnl.ts';

const ORDER = '111-0000000-0000001';
const REWARD_SUBJECT = "Here's your Gift Card Reward from your recent Amazon order";
const REWARD_BODY = `Your order ${ORDER} has earned you a $10.00 Amazon Gift Card which we have added to your Amazon account. Your order qualifies for a $10 promotional Gift Card Reward.`;
const ORDER_BODY = `Ordered Gift Cards Order # ${ORDER} Grand Total: $50.00`;
const from = 'Amazon.com <auto-confirm@amazon.com>';

test('the reward email is read as a credit on its order, never as an order', () => {
  assert.deepEqual(parseAmazonReward(REWARD_SUBJECT, REWARD_BODY), { orderNumber: ORDER, amount: 10 });
  assert.equal(parseAmazonReward('Ordered 1 item: Gift Cards', ORDER_BODY), null);
  const p = parseOrderEmail({ from, subject: REWARD_SUBJECT, text: REWARD_BODY });
  assert.equal(p.kind, 'other');
  assert.equal(p.cost, 0);
  assert.deepEqual(p.amazonReward, { orderNumber: ORDER, amount: 10 });
  const o = parseOrderEmail({ from, subject: 'Ordered 1 item: Gift Cards', text: ORDER_BODY });
  assert.equal(o.kind, 'ordered');
  assert.equal(o.cost, 50);
  assert.equal(o.amazonReward, undefined);
});

const ctx: PlanContext = { rules: [{ userId: 1, pattern: 'sam@orders.example.test' }], onlyUserId: null, knownOrders: () => new Set(), shippingRules: () => [], now: Date.parse('2026-12-14T20:00:00Z') };
const row = (uid: string, subject: string, text: string): ParsedEmailOrder => {
  const p = parseOrderEmail({ from, subject, text });
  return { uid, messageId: `<${uid}@test>`, subject, from, date: '2026-12-14T19:00:00Z', platform: 'Amazon', kind: p.kind, forwarded: false, orderNumber: p.orderNumber, itemDescription: p.itemDescription, cost: p.cost, shippingAddress: '', trackingNumbers: [], recipients: ['sam@orders.example.test'], senders: p.senders, rawSnippet: '', ...(p.amazonReward ? { amazonReward: p.amazonReward } : {}) };
};

test('reward email first, then the order email: only the order is imported, at the charged cost', () => {
  const plan = planAutoImport([row('m:reward', REWARD_SUBJECT, REWARD_BODY), row('m:order', 'Ordered 1 item: Gift Cards', ORDER_BODY)], ctx);
  assert.equal(plan.held.length, 0);
  const b = plan.users.get(1)!;
  assert.deepEqual(b.ids, ['m:order']);
  assert.equal(b.inputs[0].cost, 50);
});

// An in-memory orders table with the same rule as the database write: fill only an empty credit.
function fakeOrders() {
  const orders = new Map<string, { retailerReward: number | null }>();
  const apply = async (n: string, amount: number) => {
    const o = orders.get(n);
    if (!o || o.retailerReward != null) return 0;
    o.retailerReward = amount;
    return 1;
  };
  return { orders, apply };
}
const rewardMail = (r: AmazonReward) => ({ amazonReward: r });

test('the credit lands once the order exists, later poll or same poll, and never twice', async () => {
  const { orders, apply } = fakeOrders();
  const mail = [rewardMail({ orderNumber: ORDER, amount: 10 }), rewardMail({ orderNumber: ORDER, amount: 10 })];
  assert.equal(await applyAmazonRewards(mail, apply), 0); // order not created yet: nothing lost, the email stays in the inbox
  orders.set(ORDER, { retailerReward: null }); // the order email is imported
  assert.equal(await applyAmazonRewards(mail, apply), 1);
  assert.equal(orders.get(ORDER)!.retailerReward, 10);
  assert.equal(await applyAmazonRewards(mail, apply), 0); // re-processed: unchanged
  assert.equal(orders.get(ORDER)!.retailerReward, 10);
});

test('the credit is reference only: profit is unchanged by it', () => {
  const o = { salePrice: 60, cost: 50, shippingCost: 0, cashbackAmount: 0 };
  assert.equal(orderPnl({ ...o, retailerReward: 10 } as typeof o).profit, orderPnl(o).profit);
  assert.equal(orderPnl({ ...o, retailerReward: 10 } as typeof o).credits, 0);
});
