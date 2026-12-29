// DB-level test of lib/packageJoin.ts and the capture hook: a detail page (items, no tracking number) and the
// tracking page reached from its Track package link (tracking number, no items) join into a package with known
// items. Synthetic pages only. Run with `npm run test:amazon-backtest-db` (needs `prisma generate`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseHTML } from 'linkedom';

const dir = mkdtempSync(path.join(tmpdir(), 'package-join-db-'));
process.env.DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });

const { prisma } = await import('./db.ts');
const { archiveCapturedPage } = await import('./amazonPageArchive.ts');
const { parseAmazonPage } = await import('./amazonPageParse.ts');
const { joinArchivedPackages } = await import('./packageJoin.ts');
const { recordPackagesAndDryRun, fillUnknownPackages, submitSingleBoxOrders } = await import('./bfmrDryRun.ts');

const ORDER = '111-0000000-0000001';
const DETAIL_URL = `https://www.amazon.com/your-orders/order-details?orderID=${ORDER}`;
const trackUrl = (ship: string) => `https://www.amazon.com/progress-tracker/package?orderId=${ORDER}&shipmentId=${ship}&packageIndex=0&ref_=x`;
const item = (title: string, asin: string, qty?: number) =>
  `<div data-component="purchasedItems"><div data-component="itemImage"><img alt="">${qty ? `<div class="od-item-view-qty">${qty}</div>` : ''}</div>` +
  `<div data-component="purchasedItemsRightGrid"><div data-component="itemTitle"><a href="/dp/${asin}">${title}</a></div></div></div>`;
const box = (items: string, ship: string) =>
  `<div class="a-box"><div class="a-fixed-right-grid-inner"><div data-component="shipmentsLeftGrid">${items}</div>` +
  `<div data-component="shipmentsRightGrid"><a href="${new URL(trackUrl(ship)).pathname + new URL(trackUrl(ship)).search}">Track package</a></div></div></div>`;
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const DETAIL = page(`<div data-component="orderId">${ORDER}</div><div data-component="shipments">${
  box(item('Widget Alpha Long Name', 'B000000001', 2), 'SHIPA') + box(item('Gadget Beta Long Name', 'B000000002'), 'SHIPB')}</div>`);
const TRACKING = (tba: string) => page(`<div class="pt-delivery-card-trackingId">Tracking ID: ${tba}</div><img alt="Widget">`);

let userId = 0;
let orderId = 0;
const archive = (pageKind: string, url: string, html: string) => archiveCapturedPage(userId, { pageKind, url, html, orderCount: 1, summary: '' });
const parsed = (kind: 'detail' | 'tracking', url: string, html: string) =>
  parseAmazonPage(parseHTML(html).document as unknown as Document, kind, url);
const stored = () => prisma.orderPackage.findMany({ where: { orderId }, orderBy: { trackingNumber: 'asc' } });

before(async () => {
  userId = (await prisma.user.create({ data: { name: 'package-join-test' } })).id;
  orderId = (await prisma.order.create({ data: { userId, platform: 'Amazon', orderNumber: ORDER, orderDate: new Date('2026-12-01'), cost: 100, cancelled: false } })).id;
});
after(async () => { await prisma.$disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('a tracking page captured after the detail page gets that shipment\'s items', async () => {
  await archive('detail', DETAIL_URL, DETAIL);
  await recordPackagesAndDryRun(userId, parsed('detail', DETAIL_URL, DETAIL));
  assert.equal((await stored()).length, 0, 'the detail page alone has no tracking number');
  await archive('tracking', trackUrl('SHIPA'), TRACKING('TBA000000000001'));
  await recordPackagesAndDryRun(userId, parsed('tracking', trackUrl('SHIPA'), TRACKING('TBA000000000001')));
  const [p] = await stored();
  assert.equal(p.trackingNumber, 'TBA000000000001');
  assert.equal(p.itemsKnown, true);
  assert.deepEqual(JSON.parse(p.itemsJson), [{ title: 'Widget Alpha Long Name', asin: 'B000000001', quantity: 2 }]);
});

test('a tracking page seen before its shipment was on a detail page stays unknown, then fills from a later detail page', async () => {
  const early = page(`<div data-component="orderId">${ORDER}</div><div>Not yet shipped</div>`);
  await prisma.amazonCapturePage.deleteMany({});
  await prisma.orderPackage.deleteMany({});
  await archive('detail', DETAIL_URL, early);
  await archive('tracking', trackUrl('SHIPB'), TRACKING('TBA000000000002'));
  await recordPackagesAndDryRun(userId, parsed('tracking', trackUrl('SHIPB'), TRACKING('TBA000000000002')));
  assert.equal((await stored())[0].itemsKnown, false);
  assert.deepEqual(await joinArchivedPackages(userId, [ORDER]), []);
  await archive('detail', DETAIL_URL, DETAIL);
  assert.deepEqual(await fillUnknownPackages(userId), [orderId]);
  const [p] = await stored();
  assert.equal(p.itemsKnown, true);
  assert.deepEqual(JSON.parse(p.itemsJson), [{ title: 'Gadget Beta Long Name', asin: 'B000000002', quantity: 1, qtyAssumed: true }]);
});

test('a one-box Walmart order becomes an exact package; two numbers or another buyer do not', async () => {
  const bfmr = await prisma.buyer.create({ data: { name: 'BFMR' } });
  const other = await prisma.buyer.create({ data: { name: 'BuyingGroup' } });
  const walmart = (n: number, buyerId: number, trackingNumbers: string) => prisma.order.create({ data: {
    userId, buyerId, platform: 'Walmart', orderNumber: `10000000000000${n}`, itemDescription: 'Widget Gamma Long Name', trackingNumbers, orderDate: new Date('2026-12-01'), cost: 100, cancelled: false,
  } });
  const one = await walmart(1, bfmr.id, '1Z0000000000000001');
  const two = await walmart(2, bfmr.id, '1Z0000000000000002,1Z0000000000000003');
  const bg = await walmart(3, other.id, '1Z0000000000000004');
  const line = await prisma.bfmrReservation.create({ data: { userId, reserveId: 'R1', itemName: 'Widget Gamma Long Name', qty: 2, status: 'purchased', bfmrOrderId: one.orderNumber } });
  await submitSingleBoxOrders(userId, new Map([[one.id, 2], [two.id, 2], [bg.id, 2]]));
  const pkgs = await prisma.orderPackage.findMany({ where: { orderId: { in: [one.id, two.id, bg.id] } } });
  assert.deepEqual(pkgs.map(p => p.orderId), [one.id]);
  const logged = await prisma.bfmrDryRunLog.findMany({ where: { orderId: one.id } });
  assert.deepEqual(logged.map(l => [l.decision, JSON.parse(l.wouldSubmit)]), [['exact', [{ reservationId: line.id, qty: 2, trackingNumber: '1Z0000000000000001' }]]]);
});
