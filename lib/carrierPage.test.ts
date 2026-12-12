import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCarrierPage, CARRIER_STATUS_WORDS, hasCarrierStatusWord } from './carrierPage.ts';

// All page text below is made up.
const NOW = new Date('2026-11-26T12:00:00Z');
const iso = (t: string) => parseCarrierPage(t, NOW).deliveredAt?.toISOString();

test('delivered with a numeric date and a 12-hour time', () => {
  const r = parseCarrierPage('Tracking ID 000000000000\nDelivered\nTuesday, 11/24/26 at 2:15 PM\nSigned for by: F.DOOR', NOW);
  assert.equal(r.status, 'delivered');
  assert.equal(r.deliveredAt?.toISOString(), '2026-11-24T14:15:00.000Z');
});

test('delivered on one line with a month name and no year', () => {
  assert.equal(iso('Delivered On Friday, November 20 at 1:07 P.M.'), '2026-11-20T13:07:00.000Z');
  assert.equal(iso('Delivered Nov 20 at 12:05 AM'), '2026-11-20T00:05:00.000Z');
});

test('delivered with a full month name, year and 24-hour time', () => {
  assert.equal(iso('Delivered Monday, November 23, 2026 14:30'), '2026-11-23T14:30:00.000Z');
  assert.equal(iso('Delivered 2026-11-22 09:10'), '2026-11-22T09:10:00.000Z');
  assert.equal(iso('Delivered 22 November 2026'), '2026-11-22T12:00:00.000Z');
});

test('a yearless date after the new year points at last year', () => {
  assert.equal(parseCarrierPage('Delivered December 30 at 3:00 PM', new Date('2027-01-02T00:00:00Z')).deliveredAt?.toISOString(), '2026-12-30T15:00:00.000Z');
});

test('a date with no time keeps its day', () => {
  assert.equal(iso('Delivered\n11/24/2026'), '2026-11-24T12:00:00.000Z');
});

test('a bare Delivered step label is not a delivery', () => {
  const t = 'Label created\nShipped\nOut for delivery\nDelivered\n';
  assert.deepEqual(parseCarrierPage(t, NOW), { status: 'in_transit' });
  assert.equal(parseCarrierPage('Delivered', NOW).status, 'unknown');
});

test('estimated and not-yet wording is not a delivery', () => {
  assert.equal(parseCarrierPage('Estimated delivery\nFriday, 11/27/26 by 8:00 PM\nIn transit', NOW).status, 'in_transit');
  assert.equal(parseCarrierPage('Delivered\nEstimated delivery 11/27/26', NOW).status, 'unknown');
  assert.equal(parseCarrierPage('Not delivered yet 11/24/26', NOW).status, 'unknown');
});

test('exception and in-transit pages', () => {
  assert.equal(parseCarrierPage('Delivery exception\nUnable to deliver, recipient not available\n11/24/26', NOW).status, 'exception');
  assert.equal(parseCarrierPage('In transit\nArrived at facility, Springfield', NOW).status, 'in_transit');
  assert.equal(parseCarrierPage('Out for delivery', NOW).status, 'in_transit');
});

test('empty or unrelated text is unknown', () => {
  assert.deepEqual(parseCarrierPage('', NOW), { status: 'unknown' });
  assert.deepEqual(parseCarrierPage('Enter a tracking number', NOW), { status: 'unknown' });
});

test('an impossible date is ignored', () => {
  assert.equal(parseCarrierPage('Delivered 13/45/2026', NOW).status, 'unknown');
});

test('the common page shapes', () => {
  assert.equal(iso('Delivered Monday, 11/23/26 at 2:14 PM'), '2026-11-23T14:14:00.000Z');
  assert.equal(iso('Delivered On Monday, November 23 at 2:14 P.M.'), '2026-11-23T14:14:00.000Z');
  assert.equal(iso('DELIVERED 11/23/2026'), '2026-11-23T12:00:00.000Z');
  assert.equal(iso('Delivered Monday, 11/23 at 9:05 AM'), '2026-11-23T09:05:00.000Z');
});

test('no clear date means no delivered date', () => {
  // Relative words and a day-first date cannot be read safely.
  assert.equal(parseCarrierPage('Delivered Today at 2:14 PM', NOW).deliveredAt, undefined);
  assert.equal(parseCarrierPage('Delivered 23/11/2026', NOW).status, 'unknown');
  // A delivery in the future was misread.
  assert.equal(parseCarrierPage('Delivered 12/30/2026', NOW).status, 'unknown');
  assert.equal(parseCarrierPage('Delivered 11/23/1999', NOW).status, 'unknown');
});

test('status words are shared and found case-insensitively', () => {
  assert.ok(CARRIER_STATUS_WORDS.includes('delivered'));
  assert.ok(CARRIER_STATUS_WORDS.includes('in transit'));
  assert.equal(hasCarrierStatusWord('Loading... DELIVERED'), true);
  assert.equal(hasCarrierStatusWord('Out For Delivery'), true);
  assert.equal(hasCarrierStatusWord('Enter a tracking number'), false);
  assert.equal(hasCarrierStatusWord(''), false);
});

test('a year-less date resolves on or after the order date, never before it', () => {
  const now = new Date('2026-11-27T12:00:00Z');
  const ordered = new Date('2026-11-25T16:00:00Z');
  // Not yet reached: the date is in the future, so it is not a delivery.
  assert.deepEqual(parseCarrierPage('Delivered Dec 11', now, ordered), { status: 'unknown' });
  // A day since the order: kept in the order's year.
  const r = parseCarrierPage('Delivered Nov 26', now, ordered);
  assert.equal(r.status, 'delivered');
  assert.equal(r.deliveredAt?.toISOString(), '2026-11-26T12:00:00.000Z');
  // Order placed in December, delivered in January: rolls into the next year.
  const jan = parseCarrierPage('Delivered Jan 3', new Date('2027-01-10T12:00:00Z'), new Date('2026-12-28T12:00:00Z'));
  assert.equal(jan.deliveredAt?.toISOString(), '2027-01-03T12:00:00.000Z');
  // A dated year before the order is no delivery.
  assert.equal(parseCarrierPage('Delivered Dec 11, 2025', now, ordered).status, 'unknown');
});

test('an arrival estimate is not a delivery', () => {
  const now = new Date('2026-11-27T12:00:00Z');
  assert.equal(parseCarrierPage('Delivered\nArrives Nov 26', now, new Date('2026-11-20T00:00:00Z')).status, 'unknown');
  assert.equal(parseCarrierPage('Arriving by Nov 26 - will be delivered', now).status, 'unknown');
});

// FedEx's live page for a delivered package keeps "Delivered" hidden; these are made-up texts in its shape.
const fedex = (...middle: string[]) => [
  'Fedex Home', 'Shipping', 'Tracking', 'Sign Up or Log In', '#', '000000000000', ...middle,
  'OUR COMPANY', 'About FedEx', 'Terms of Use', 'Privacy & Security', 'Your Privacy Choices',
].join('\n');
const SIGNED = fedex('Tuesday', '11/24/2026 at 1:35 pm', '', 'Signed for by: A.TESTER', '', 'FROM', 'SPRINGFIELD, ZZ US', 'TO',
  'SHELBYVILLE, ZZ US', 'View more details', 'How was your delivery?', 'Report missing package', 'Obtain proof of delivery');

test('FedEx delivered page with the status label hidden', () => {
  const r = parseCarrierPage(SIGNED, NOW);
  assert.equal(r.status, 'delivered');
  assert.equal(r.deliveredAt?.toISOString(), '2026-11-24T13:35:00.000Z');
  // Not signed for: the date still sits between the number and "How was your delivery?".
  const left = fedex('Monday', '11/23/2026 at 10:02 am', 'FROM', 'SPRINGFIELD, ZZ US', 'TO', 'SHELBYVILLE, ZZ US',
    'View more details', 'How was your delivery?', 'Report missing package', 'Obtain proof of delivery');
  assert.equal(parseCarrierPage(left, NOW).deliveredAt?.toISOString(), '2026-11-23T10:02:00.000Z');
  // The order date still bounds it.
  assert.equal(parseCarrierPage(SIGNED, NOW, new Date('2026-11-25T00:00:00Z')).status, 'unknown');
});

test('FedEx delivered layout only counts in its own shape', () => {
  // An estimate between the number and the marker is no delivery.
  assert.equal(parseCarrierPage(fedex('Estimated delivery', '11/24/2026', 'Signed for by: A.TESTER'), NOW).status, 'unknown');
  // A merchant page asking about the delivery, with a date, but no "#" and tracking number above it.
  assert.equal(parseCarrierPage('Your order\nArriving soon\n11/24/2026\nHow was your delivery?', NOW).status, 'unknown');
  assert.equal(parseCarrierPage('Order 11/24/2026\nObtain proof of delivery', NOW).status, 'unknown');
  // The marker too far below the number.
  const far = fedex('Tuesday', '11/24/2026 at 1:35 pm', ...Array.from({ length: 12 }, (_, i) => `Line ${i}`), 'Obtain proof of delivery');
  assert.equal(parseCarrierPage(far, NOW).status, 'unknown');
});

test('FedEx in-transit, not-found and several-shipments pages', () => {
  const transit = fedex('Estimated delivery', 'Friday', '11/27/2026 by end of day', 'Label created', 'On the way',
    'Out for delivery', 'Delivered', 'FROM', 'SPRINGFIELD, ZZ US', 'TO', 'SHELBYVILLE, ZZ US', 'View more details');
  assert.deepEqual(parseCarrierPage(transit, NOW), { status: 'in_transit' });
  const notFound = 'Tracking\nTrack Another Shipment\nWe can’t find that tracking number. Please check with the shipper to make sure it’s the correct one.';
  assert.deepEqual(parseCarrierPage(notFound, NOW), { status: 'unknown' });
  const duplicate = 'Tracking\nDuplicate results found\nMore than one shipment was found with the following tracking number(s).';
  assert.deepEqual(parseCarrierPage(duplicate, NOW), { status: 'unknown' });
});

test('the FedEx delivered lines are status words', () => {
  assert.equal(hasCarrierStatusWord(SIGNED.replace(/Signed for by[^\n]*\n/, '')), true);
  assert.equal(hasCarrierStatusWord('Obtain proof of delivery'), true);
  assert.equal(hasCarrierStatusWord('How was your delivery?'), true);
  assert.equal(hasCarrierStatusWord('Signed for by: A.TESTER'), true);
  assert.equal(hasCarrierStatusWord('Your Privacy Choices'), false);
});

test('UPS delivered page with the date on its own line', () => {
  const page = [
    'Tracking No. or Delivery Notice', 'Delivered check_circle', '1Z0000000000000000', 'content_copy', 'Copy Tracking Number',
    'check', 'close', 'Tracking number copied to clipboard.', 'Wednesday, November 25', 'Left at the Front Desk', 'at',
    '10:03 A.M.', 'Delivered To', 'SPRINGFIELD, ST US', 'Received By', 'F DOOR', 'Show Details keyboard_arrow_down',
  ];
  assert.deepEqual(parseCarrierPage(page.join('\n'), NOW), { status: 'delivered', deliveredAt: new Date('2026-11-25T10:03:00Z') });
  // Signed for, so no "Left at" line.
  assert.equal(iso(page.filter(l => !l.startsWith('Left at')).join('\n')), '2026-11-25T10:03:00.000Z');
});

test('UPS delivered layout only counts in its own shape', () => {
  // An estimate just before the date.
  const est = 'Delivered check_circle\nEstimated delivery\nWednesday, November 25\nDelivered To\nSPRINGFIELD, ST US';
  assert.equal(parseCarrierPage(est, NOW).deliveredAt, undefined);
  // No "delivered" anywhere on the page.
  assert.equal(parseCarrierPage('Wednesday, November 25\nReceived By\nF DOOR', NOW).status, 'unknown');
  // A date more than a few lines above the delivered-only lines.
  const far = 'Delivered check_circle\n1Z0000000000000000\ncontent_copy\nCopy\nclose\nWednesday, November 25\na\nb\nc\nd\nDelivered To';
  assert.equal(parseCarrierPage(far, NOW).status, 'unknown');
});
