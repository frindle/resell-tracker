import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCarrierPage, hasCarrierStatusWord } from './carrierPage.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NOW = new Date('2026-11-26T12:00:00Z');

// Load the escalation sample file.
const ESCALATION_PATH = path.join(__dirname, 'fixtures', 'escalations', 'aeeecbc09bed-fail-carrier-page-aeeecbc0.txt');
const rawText = fs.readFileSync(ESCALATION_PATH, 'utf8');

// Extract the page text section: everything after "Page text, shaped:\n".
const pageTextMarker = 'Page text, shaped:';
const pageTextStart = rawText.indexOf(pageTextMarker);
const pageText = pageTextStart >= 0 ? rawText.slice(pageTextStart + pageTextMarker.length).trim() : '';

// Verify the public API exists before using it.
assert.strictEqual(typeof parseCarrierPage, 'function', 'parseCarrierPage must be a function');
assert.strictEqual(typeof hasCarrierStatusWord, 'function', 'hasCarrierStatusWord must be a function');

// Guard test names: these must PASS on current code and after the fix.
const GUARDS = [
  "guard: delivered with a parseable date still returns delivered",
  "guard: estimated and not-yet wording is not a delivery",
  "guard: exception and in-transit pages stay the same",
  "guard: empty or unrelated text is unknown",
  "guard: an impossible date is ignored",
  "guard: pages with delivered and a valid date still return delivered",
];

// --- Main failing test: escalation sample with "delivered" but no parseable date ---
test('escalation sample: delivered without a parseable date returns delivered', () => {
  assert.ok(pageText.length > 0, 'pageText should not be empty');
  // The sample contains "delivered <w>" and "delivered to" lines.
  assert.ok(/\bdelivered\b/i.test(pageText), 'sample should contain "delivered"');
  // Currently this returns 'exception' because the footer text contains "exception".
  const result = parseCarrierPage(pageText, NOW);
  assert.equal(result.status, 'delivered', 'should return delivered when text contains delivered but no parseable date');
});

// --- Guard tests (must PASS on current code) ---
test("guard: delivered with a parseable date still returns delivered", () => {
  const r = parseCarrierPage('Tracking ID 000000000000\nDelivered\nTuesday, 11/24/26 at 2:15 PM\nSigned for by: F.DOOR', NOW);
  assert.equal(r.status, 'delivered');
  assert.equal(r.deliveredAt?.toISOString(), '2026-11-24T14:15:00.000Z');
});

test("guard: estimated and not-yet wording is not a delivery", () => {
  assert.equal(parseCarrierPage('Estimated delivery\nFriday, 11/27/26 by 8:00 PM\nIn transit', NOW).status, 'in_transit');
  assert.equal(parseCarrierPage('Delivered\nEstimated delivery 11/27/26', NOW).status, 'unknown');
  assert.equal(parseCarrierPage('Not delivered yet 11/24/26', NOW).status, 'unknown');
});

test("guard: exception and in-transit pages stay the same", () => {
  assert.equal(parseCarrierPage('Delivery exception\nUnable to deliver, recipient not available\n11/24/26', NOW).status, 'exception');
  assert.equal(parseCarrierPage('In transit\nArrived at facility, Springfield', NOW).status, 'in_transit');
  assert.equal(parseCarrierPage('Out for delivery', NOW).status, 'in_transit');
});

test("guard: empty or unrelated text is unknown", () => {
  assert.deepEqual(parseCarrierPage('', NOW), { status: 'unknown' });
  assert.deepEqual(parseCarrierPage('Enter a tracking number', NOW), { status: 'unknown' });
});

test("guard: an impossible date is ignored", () => {
  assert.equal(parseCarrierPage('Delivered 13/45/2026', NOW).status, 'unknown');
});

test("guard: pages with delivered and a valid date still return delivered", () => {
  // These all have parseable dates, so they should still return delivered (unchanged behavior).
  assert.equal(parseCarrierPage('Delivered On Friday, November 20 at 1:07 P.M.', NOW).status, 'delivered');
  assert.equal(parseCarrierPage('DELIVERED 11/23/2026', NOW).status, 'delivered');
  assert.equal(parseCarrierPage('Delivered Monday, 11/23 at 9:05 AM', NOW).status, 'delivered');
});

// --- Additional failing test: simple text with "delivered" but no date ---
test('simple text with "delivered" but no parseable date returns delivered', () => {
  const text = 'tracking details\ndelivered <w>\n<n>\n<w>\n<w> tracking number';
  const result = parseCarrierPage(text, NOW);
  assert.equal(result.status, 'delivered', 'text with "delivered" but no date should return delivered');
});

// --- Another failing test: "delivered to" without date ---
test('"delivered to" line without a parseable date returns delivered', () => {
  const text = 'scan <w>\n<w>\ntracking no or delivery notice\ndelivered <w>\n<n>\n<w>\n<w> tracking number\ndelivered to\n<w>+ us';
  const result = parseCarrierPage(text, NOW);
  assert.equal(result.status, 'delivered', '"delivered to" without date should return delivered');
});

// Run all tests when executed directly
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  console.log('Run with: node --experimental-strip-types --test carrierPage.parse-carrier-page.test.ts');
}
