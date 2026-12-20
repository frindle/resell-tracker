// Package extraction from Amazon pages. Synthetic markup only, and it is a GUESS
// at Amazon's structure: no real saved page exists in this repo. These tests
// prove the extractor's logic, not that the selectors match live Amazon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { parseAmazonPage } from './amazonPageParse.ts';
import { shipmentItems, shipmentKey } from './amazonPackages.ts';

const doc = (html: string) => parseHTML(`<!doctype html><html><body>${html}</body></html>`).document as unknown as Document;
const DETAIL_URL = 'https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001';
const TRACK_URL = 'https://www.amazon.com/gp/your-account/ship-track?orderId=111-0000000-0000001&shipmentId=XYZ';

const item = (title: string, qty?: number, asin = 'B000000001') =>
  `<div class="item-row"><div data-component="itemTitle"><a href="/dp/${asin}">${title}</a></div>${qty ? `<span class="od-item-view-qty">${qty}</span>` : ''}</div>`;
const shipment = (tracking: string | null, items: string) =>
  `<div data-component="shipment"><div>${tracking ? `Tracking ID: ${tracking}` : 'Not yet shipped'}</div><div data-component="purchasedItems">${items}</div></div>`;
const detail = (inner: string) => doc(`<div id="orderDetails" class="order-details"><div data-component="shipments">${inner}</div></div>`);

const pk = (d: Document, kind: 'detail' | 'tracking' = 'detail') => parseAmazonPage(d, kind, kind === 'detail' ? DETAIL_URL : TRACK_URL).orders[0]?.packages;

test('detail: two shipments of one order become two packages with their own items', () => {
  const p = pk(detail(
    shipment('TBA000000000001', item('Widget Alpha Long Name', 2)) +
    shipment('TBA000000000002', item('Gadget Beta Long Name', undefined, 'B000000002') + item('Widget Alpha Long Name', 1)),
  ))!;
  assert.equal(p.length, 2);
  assert.equal(p[0].trackingNumber, 'TBA000000000001');
  assert.equal(p[0].carrier, 'Amazon Logistics');
  assert.deepEqual(p[0].items, [{ title: 'Widget Alpha Long Name', asin: 'B000000001', quantity: 2 }]);
  assert.equal(p[1].items?.length, 2);
  assert.equal(p[1].items?.[0].quantity, 1);
  assert.equal(p[1].items?.[0].qtyAssumed, true); // no badge shown -> assumed, and flagged
});

test('detail: a shipment that has not shipped yet (no tracking) is not a package', () => {
  const p = pk(detail(shipment(null, item('Widget Alpha Long Name')) + shipment('TBA000000000002', item('Gadget Beta Long Name', 3, 'B000000002'))))!;
  assert.equal(p.length, 1);
  assert.equal(p[0].trackingNumber, 'TBA000000000002');
});

test('detail: shipment block whose items cannot be read is stored with items null, not guessed', () => {
  const p = pk(detail(`<div data-component="shipment"><div>Tracking ID: TBA000000000001</div><div>no recognisable item markup</div></div>`))!;
  assert.equal(p.length, 1);
  assert.equal(p[0].items, null);
});

test('detail: no shipment blocks at all -> packages from the tracking numbers with items null', () => {
  const p = pk(doc(`<div id="orderDetails"><div class="item-row"><div data-component="itemTitle"><a href="/dp/B000000001">Widget Alpha Long Name</a></div></div><div>Tracking ID: TBA000000000001</div></div>`))!;
  assert.equal(p.length, 1);
  assert.equal(p[0].items, null);
});

test('detail: a shipment block with two tracking numbers is ambiguous -> both packages unknown', () => {
  const p = pk(detail(`<div data-component="shipment"><div>Tracking ID: TBA000000000001</div><div>Tracking ID: TBA000000000002</div>${item('Widget Alpha Long Name')}</div>`))!;
  assert.equal(p.length, 2);
  assert.ok(p.every(x => x.items === null));
});

test('detail: same tracking in two blocks with different items -> kept once, items unknown', () => {
  const p = pk(detail(shipment('TBA000000000001', item('Widget Alpha Long Name', 1)) + shipment('TBA000000000001', item('Gadget Beta Long Name', 1, 'B000000002'))))!;
  assert.equal(p.length, 1);
  assert.equal(p[0].items, null);
});

test('detail: UPS tracking gets a carrier, qty read from "Qty:" text', () => {
  const p = pk(detail(`<div data-component="shipment"><div>Carrier: UPS</div>\n<div>Tracking ID: 1Z0000000000000001 </div>\n\n<div class="row"><div data-component="itemTitle"><a href="/dp/B000000001">Widget Alpha Long Name</a></div><span>Qty: 4</span></div></div>`))!;
  assert.equal(p[0].carrier, 'UPS');
  assert.equal(p[0].items?.[0].quantity, 4);
  assert.equal(p[0].items?.[0].qtyAssumed, undefined);
});

test('tracking page: one package with its item', () => {
  const p = pk(doc(`<div class="pt-delivery-card-trackingId">Tracking ID: TBA000000000001</div>${item('Widget Alpha Long Name')}`), 'tracking')!;
  assert.equal(p.length, 1);
  assert.equal(p[0].trackingNumber, 'TBA000000000001');
  assert.equal(p[0].items?.[0].title, 'Widget Alpha Long Name');
  assert.equal(p[0].source, 'tracking');
});

test('tracking page: bare product links (browsing history, side cart, carousel, ad) are never the package items', () => {
  const noise = [
    `<div id="nav-flyout-timeline"><div class="nav-timeline-item"><a href="/dp/B000000007">Desktop Computer Seen Earlier</a></div></div>`,
    `<ul><li><div id="sc-item-X" class="a-row ewc-item"><a href="/dp/B000000008">Tablet Sitting In The Cart</a></div></li></ul>`,
    `<ol class="a-carousel"><li class="a-carousel-card"><a href="/dp/B000000009">Quad Port Remote KVM Switch</a><span>2</span></li></ol>`,
    `<div class="sponsored"><a href="/gp/product/B00000000A">Sponsored Ad</a></div>`,
  ].join('');
  const only = pk(doc(`<div class="pt-delivery-card-trackingId">Tracking ID: TBA000000000001</div>${noise}`), 'tracking')!;
  assert.equal(only[0].items, null);
  const marked = pk(doc(`<div class="pt-delivery-card-trackingId">Tracking ID: TBA000000000001</div>${item('Widget Alpha Long Name')}${noise}`), 'tracking')!;
  assert.deepEqual(marked[0].items?.map(i => i.asin), ['B000000001']);
});

test('tracking page: no item links -> items null', () => {
  const p = pk(doc(`<div class="pt-delivery-card-trackingId">Tracking ID: TBA000000000001</div>`), 'tracking')!;
  assert.equal(p[0].items, null);
});

test('existing trackingNumbers field is unchanged by package capture', () => {
  const page = parseAmazonPage(detail(shipment('TBA000000000001', item('Widget Alpha Long Name', 2))), 'detail', DETAIL_URL);
  assert.deepEqual(page.orders[0].trackingNumbers, ['TBA000000000001']);
});

// Shaped like real detail pages (2026-12): items and a Track package link per shipment box, no tracking number.
const ORDER = '111-0000000-0000001';
const OD = ORDER.replace(/-/g, '');
const trackHref = (ship: string, idx = 0) => `/progress-tracker/package?orderId=${ORDER}&shipmentId=${ship}&packageIndex=${idx}&ref_=x`;
const realItem = (title: string, asin: string, qty?: number) =>
  `<div data-component="purchasedItems"><div data-component="itemImage"><img alt="">${qty ? `<div class="od-item-view-qty">${qty}</div>` : ''}</div>` +
  `<div data-component="purchasedItemsRightGrid"><div data-component="itemTitle"><a href="/dp/${asin}">${title}</a></div><div data-component="quantity"></div></div></div>`;
const box = (items: string, links: string) =>
  `<div class="a-box"><div class="a-fixed-right-grid-inner"><div data-component="shipmentsLeftGrid">${items}</div>` +
  `<div data-component="shipmentsRightGrid"><div data-component="shipmentConnections">${links}</div></div></div></div>`;
const link = (href: string) => `<span class="a-button"><a class="a-button-text" href="${href}">Track package</a></span>`;

test('detail shipments: items keyed by each Track package link; cancel and preship links ignored', () => {
  const m = shipmentItems(doc(`<div data-component="shipments">${
    box(realItem('Widget Alpha Long Name', 'B000000001', 2), link(trackHref('SHIPA')) + link(`/progress-tracker/package/in-transit/cancel?orderId=${ORDER}&shipmentId=SHIPB&packageIndex=0`)) +
    box(realItem('Gadget Beta Long Name', 'B000000002'), link(trackHref('SHIPB'))) +
    box(realItem('Unshipped Gamma Name', 'B000000003'), link(`/progress-tracker/package/preship/cancel-items?orderID=${ORDER}`))
  }</div>`));
  assert.deepEqual([...m.keys()], [`${OD}|SHIPA|0`, `${OD}|SHIPB|0`]);
  assert.deepEqual(m.get(`${OD}|SHIPA|0`), [{ title: 'Widget Alpha Long Name', asin: 'B000000001', quantity: 2 }]);
  assert.deepEqual(m.get(`${OD}|SHIPB|0`), [{ title: 'Gadget Beta Long Name', asin: 'B000000002', quantity: 1, qtyAssumed: true }]);
});

test('detail shipments: one box holding two shipments\' links is unknown, not a guess', () => {
  const m = shipmentItems(doc(box(realItem('Widget Alpha Long Name', 'B000000001', 2), link(trackHref('SHIPA')) + link(trackHref('SHIPB')))));
  assert.equal(m.get(`${OD}|SHIPA|0`), null);
  assert.equal(m.get(`${OD}|SHIPB|0`), null);
});

test('shipmentKey: a tracking page URL matches the detail link it came from; an item-only link has none', () => {
  assert.equal(shipmentKey(`https://www.amazon.com/progress-tracker/package?_encoding=UTF8&orderId=${ORDER}&packageIndex=0&shipmentId=SHIPA&vt=X`), shipmentKey(trackHref('SHIPA')));
  assert.notEqual(shipmentKey(trackHref('SHIPA', 1)), shipmentKey(trackHref('SHIPA', 0)));
  assert.equal(shipmentKey(`/progress-tracker/package?itemId=abc&orderId=${ORDER}`), null);
});
