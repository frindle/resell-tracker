// The costcoReceipts plan in config/plans.json: validates, opens at most 5 receipts, posts only the receipt's text to the
// named endpoint, stops when signed out or at a checkpoint, and changes nothing on the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validatePlanFile } from './stepPlan.ts';
import { parseCostcoReceiptText } from './costcoReceiptPage.ts';
import { urlDenied, INTERPRETER_VERSION, type Plan2 } from './plan2.ts';

const raw = JSON.parse(readFileSync(new URL('../config/plans.json', import.meta.url), 'utf8'));
const plan = raw.plans.costcoReceipts;
type Step = { id: string; do: string; url?: string; to?: string; code?: string; selector?: string; data?: Record<string, string>; then?: Step[]; else?: unknown };
const walk = (steps: Step[], out: Step[] = []): Step[] => { for (const s of steps) { out.push(s); walk(s.then ?? [], out); } return out; };
const all = walk(plan.steps);

test('the costcoReceipts plan validates and is served as available', () => {
  const r = validatePlanFile(raw);
  assert.equal(r.ok, true, r.ok ? '' : r.reason);
  const f = (r as { file: { plans2: Record<string, Plan2>; unavailable: Record<string, string> } }).file;
  assert.ok(f.plans2.costcoReceipts, JSON.stringify(f.unavailable));
  assert.ok(plan.minInterpreter <= INTERPRETER_VERSION);
});

test('it opens one Costco page that the URL deny filter allows', () => {
  const opens = all.filter(s => s.do === 'open');
  assert.equal(opens.length, 1);
  assert.equal(new URL(opens[0].url!).hostname, 'www.costco.com');
  assert.ok(!urlDenied(opens[0].url!));
});

test('it posts at most 5 receipts, each only the text from the receipt number to its TOTAL', () => {
  const posts = all.filter(s => s.do === 'post');
  assert.equal(posts.length, 5);
  posts.forEach((p, i) => { assert.equal(p.to, 'costco-receipt'); assert.deepEqual(p.data, { text: `{receipt${i + 1}.text}` }); });
  const reads = all.filter(s => s.do === 'read') as (Step & { fields: { text: { regex: string } } })[];
  assert.equal(reads.length, 5);
  // The page's visible text: another window and the receipt list come before the receipt, the card line after its TOTAL.
  const page = ['Need help?', '12/16/2026', '$45.98', 'View Receipt', 'Orders & Purchases', '21132000100012612161234', 'Member 1', 'E\t11\tUBER GC\t39.99 N', '\t22\tTOTAL CEREAL\t5.99 N', '\tSUBTOTAL\t45.98', '\tTAX\t0.00', '\t****\tTOTAL\t45.98', 'XXXX card line'].join('\n');
  for (const r of reads) {
    const text = new RegExp(r.fields.text.regex, 'i').exec(page)![0];
    assert.ok(text.startsWith('2113200') && text.endsWith('45.98') && !text.includes('card line'));
    const got = parseCostcoReceiptText(text)!;
    assert.deepEqual([got.warehouseName, got.transactionDate, got.total, got.itemArray!.length], ['#1320', '2026-12-16', 45.98, 2]);
    assert.equal(new RegExp(r.fields.text.regex, 'i').exec(page.replace('21132000100012612161234', '')), null);
  }
});

test('it only clicks the Warehouse tab, a View Receipt button or Close, and stops when signed out or at a checkpoint', () => {
  for (const c of all.filter(s => s.do === 'click')) assert.match(c.selector!, /myWarehouseOrdersTab|ViewInWareHouseReciept"\]$|aria-label="Close" i\]$/);
  assert.equal(all.find(s => s.id === 'ready')?.else, 'signed-out');
  assert.ok(all.some(s => s.do === 'fail' && s.code === 'checkpoint'));
});
