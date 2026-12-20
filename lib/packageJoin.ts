// Joins a detail page's per-shipment items to the tracking numbers on the
// tracking pages reached from the same "Track package" links, through the
// 30-day page archive (lib/amazonPageArchive.ts). A detail page shows items but
// no tracking number; a tracking page shows the number but its items only as
// images (lib/amazonPackages.ts). Read-only: callers store the result.
import { parseHTML } from 'linkedom';
import { prisma } from '@/lib/db';
import { parseAmazonPage } from '@/lib/amazonPageParse';
import { shipmentItems, shipmentKey, type PackageItem, type ParsedPackage } from '@/lib/amazonPackages';
import { gunzipHtml } from '@/lib/amazonPageArchive';

const docOf = (gz: Uint8Array) => parseHTML(gunzipHtml(gz)).document as unknown as Document;

/** Packages whose items are known, per order, from archived detail + tracking pages. Orders with nothing joinable are left out. */
export async function joinArchivedPackages(userId: number, orderNumbers: readonly string[]): Promise<{ orderNumber: string; packages: ParsedPackage[] }[]> {
  const out: { orderNumber: string; packages: ParsedPackage[] }[] = [];
  for (const orderNumber of new Set(orderNumbers)) {
    if (!/\d{3}-\d{7}-\d{7}/.test(orderNumber)) continue;
    const pages = await prisma.amazonCapturePage.findMany({
      where: { userId, pageKind: { in: ['detail', 'tracking'] }, url: { contains: orderNumber }, htmlGz: { not: null } },
      orderBy: { id: 'desc' }, take: 40, select: { pageKind: true, url: true, htmlGz: true },
    });
    // The newest detail page that shows a shipment decides its items.
    const items = new Map<string, PackageItem[] | null>();
    for (const p of pages.filter(p => p.pageKind === 'detail').slice(0, 3)) {
      for (const [k, v] of shipmentItems(docOf(p.htmlGz!))) if (!items.has(k)) items.set(k, v);
    }
    const byTracking = new Map<string, ParsedPackage>();
    for (const p of pages.filter(p => p.pageKind === 'tracking')) {
      const key = shipmentKey(p.url);
      const its = key ? items.get(key) : undefined;
      if (!its) continue;
      const found = parseAmazonPage(docOf(p.htmlGz!), 'tracking', p.url).orders[0]?.packages ?? [];
      if (found.length !== 1) continue;
      const prior = byTracking.get(found[0].trackingNumber);
      // One tracking number reached from two shipments with different items: unknown, not a guess.
      if (prior) { if (JSON.stringify(prior.items) !== JSON.stringify(its)) prior.items = null; continue; }
      byTracking.set(found[0].trackingNumber, { ...found[0], items: its, source: 'detail' });
    }
    const packages = [...byTracking.values()].filter(p => p.items);
    if (packages.length) out.push({ orderNumber, packages });
  }
  return out;
}
