// The command types POST /api/extension/commands will queue, pulled out of
// app/api/extension/commands/route.ts so the allow-list is testable without
// a database -- route.ts imports and uses this directly (not a copy).
//
// Adding a type here only lets the app QUEUE it; something still has to
// claim it. The headless sidecar's handlers live in sidecar/src/poll.js's
// SITES map, and anything it does not implement (SYNC_BIGSKY) is left for a
// real browser extension to pick up.

export const EXTENSION_COMMAND_TYPES = [
  'SYNC_AMAZON',
  'SYNC_WALMART',
  // The order pages of specific Walmart orders the email left out (lib/gapFill.ts).
  'SYNC_WALMART_ORDER',
  'SYNC_COSTCO',
  'SYNC_BFMR',
  'SYNC_BIGSKY',
  'SCRAPE_CBM',
  'SYNC_AMAZON_ORDER',
  // Details for specific Costco orders the email left out (lib/gapFill.ts).
  'SYNC_COSTCO_ORDER',
  'SYNC_AMAZON_PAGES',
  'SCRAPE_MGCP',
  // One order's Costco eGift cards, read from the delivery site in a real
  // browser (lib/egiftScrape.ts). Extension-only: the sidecar does not claim it.
  'SCRAPE_EGIFT',
  // Tracking for Amazon orders that shipped without a number (lib/amazonTracking.ts).
  'TRACK_AMAZON',
  // Targeted page visits for Amazon orders an email said need one (lib/amazonVisitQueue.ts).
  'VISIT_AMAZON',
  // FedEx / UPS public tracking pages read for BG-bound shipments (lib/carrierPlan.ts).
  'TRACK_CARRIER',
  // Extension-only (the sidecar does not claim it): opens the store's return-label page and posts the
  // images to /api/extension/return-label (lib/amazonReturnLabelDb.ts).
  'FETCH_RETURN_LABEL',
  // One Amazon eGift link read by the signed amazonEgift plan (lib/amazonEgift.ts); the payload is the plan's inputs, link included until the command ends.
  'FETCH_AMAZON_EGIFT',
  // One CashStar Best Buy eGift link read by the signed cashstarEgift plan (lib/cashstarEgift.ts); same payload rule as Amazon's.
  'FETCH_CASHSTAR_EGIFT',
  // One Uber eGift link read by the signed uberEgift plan (lib/uberEgift.ts), queued when the sidecar hands an order over.
  'FETCH_UBER_EGIFT',
  // One order's Costco eGift cards read by the signed costcoEgiftCards plan (lib/costcoEgift.ts), queued in place of SCRAPE_EGIFT when EGIFT_RUNNER=plan.
  'FETCH_COSTCO_EGIFT',
  // Runs a named format-2 plan with typed inputs ({plan, inputs}); the result posts to /api/extension/plan-result. The Track Carrier lookups queue it (lib/carrierQueue.ts) for an extension that runs the trackCarrier plan.
  'RUN_PLAN',
  // Daily: the Chrome extension re-reads portal rates for {merchants} (lib/portalRefresh.ts).
  'REFRESH_PORTAL_RATES',
] as const;

export type ExtensionCommandType = (typeof EXTENSION_COMMAND_TYPES)[number];

export function isExtensionCommandType(type: string): type is ExtensionCommandType {
  return (EXTENSION_COMMAND_TYPES as readonly string[]).includes(type);
}
