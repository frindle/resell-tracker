// Costco eGift cards, read by the signed costcoEgiftCards plan (config/plans.json) when EGIFT_RUNNER=plan.
// The command is FETCH_COSTCO_EGIFT and its payload IS the plan's inputs: { orderId, dryRun, link, email }. Link and email
// are secrets: they live in the payload only while the command is pending or running (the commands routes scrub them
// afterwards), and nothing here logs, returns or echoes them. The plan posts one result per card (read "N of M" off the
// card page) and fails the run unless it saw the last card, so a run that ends early is a failed command, not a short success.
// A dry run (dryRun 1) saves nothing and answers with counts only.

import { parseEgiftCard, parseEgiftImage, type EgiftCardData, type EgiftImage } from './egiftScrape.ts';

export const FETCH_COSTCO_EGIFT = 'FETCH_COSTCO_EGIFT';
export const COSTCO_EGIFT_PLAN = 'costcoEgiftCards';
export const COSTCO_EGIFT_LINK_PREFIX = 'https://www.memberedelivery.com/';
/** The plan's email input (config/plans.json, type id). An address it would reject cannot be queued. */
export const COSTCO_EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}$/;

/** The command for one order. Key order is fixed: the queue finds a real or dry one by its text. */
export function costcoEgiftCommand(orderId: number, link: string, email: string, dryRun = false) {
  return { type: FETCH_COSTCO_EGIFT, targetBrowser: 'chrome', payload: JSON.stringify({ orderId, dryRun: dryRun ? 1 : 0, link, email }) };
}
/**
 * Where-fragment for the REAL (saving) commands of an order, open or scrubbed. A dry run has `"dryRun":1`, so it never
 * matches. Prisma-shaped plain data so the pure side can test it.
 */
export function costcoRealPayloadWhere(orderId: number) {
  const head = `{"orderId":${orderId},"dryRun":0`;
  return { type: FETCH_COSTCO_EGIFT, OR: [{ payload: { startsWith: `${head},` } }, { payload: `${head}}` }] };
}

/** { orderId, dryRun } of a stored payload (open or scrubbed), or null. */
export function costcoPayloadInfo(payload: string | null): { orderId: number; dryRun: boolean } | null {
  try {
    const p = JSON.parse(payload ?? '') as { orderId?: unknown; dryRun?: unknown } | null;
    return p && typeof p.orderId === 'number' && Number.isInteger(p.orderId) && p.orderId > 0 ? { orderId: p.orderId, dryRun: p.dryRun === 1 } : null;
  } catch { return null; }
}

type Cmd = { type: string; payload: string | null; status: string } | null;

/** The result must come from a running costcoEgiftCards command for the same order. Returns an error text, or null. */
export function checkCostcoEgiftCommand(row: Cmd, data: Record<string, unknown>): string | null {
  if (!row) return 'unknown command';
  if (row.status !== 'running') return 'command is not running';
  if (row.type !== FETCH_COSTCO_EGIFT) return 'command is for another plan';
  const info = costcoPayloadInfo(row.payload);
  if (!info) return 'command payload is not valid';
  if (data.orderId !== info.orderId) return 'ids do not match the command';
  return null;
}

/** "DoorDash $50 eGift Cards" -> { merchant: 'DoorDash', value: 50 }; null when the title names no merchant and amount. */
export function parseCostcoTitle(title: unknown): { merchant: string; value: number } | null {
  const m = /^\s*(.+?)\s+\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/.exec(String(title ?? ''));
  const value = m ? Number(m[2].replace(/,/g, '')) : 0;
  return m && value > 0 ? { merchant: m[1].replace(/\s+/g, ' ').trim().slice(0, 80), value } : null;
}

const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, '') : '');
/**
 * One card from what the plan read. The code comes from "Code:"; a card with only a PIN (DoorDash) uses the PIN as its code.
 * A PIN equal to the code is not stored twice. The merchant and value come from the card page's title, else the redemption
 * page's; with neither, parseEgiftCard keeps the card flagged for review.
 */
export function costcoCard(d: Record<string, unknown>): EgiftCardData | null {
  const code = clean(d.code);
  const pin = clean(d.pin);
  const title = parseCostcoTitle(d.title) ?? parseCostcoTitle(d.itemTitle);
  return parseEgiftCard({ cardNumber: code || pin, ...(code && pin && pin !== code ? { pin } : {}), ...(title ?? {}) });
}

export interface CostcoEgiftDeps {
  findCommand: (id: number) => Promise<Cmd>;
  saveCard: (userId: number, orderId: number, card: EgiftCardData, image: EgiftImage | null) => Promise<{ status: number; json: Record<string, unknown> }>;
}
type Answer = { status: number; json: Record<string, unknown> };

/** Saves one card the plan read, through the same save as POST /api/extension/egift. A dry run saves nothing and says only how many cards it saw. */
export async function saveCostcoEgift(
  deps: CostcoEgiftDeps, userId: number, commandId: number | null, data: Record<string, unknown>, files: readonly { role: string; b64: string }[],
): Promise<Answer> {
  const row = commandId == null ? null : await deps.findCommand(commandId);
  const wrong = checkCostcoEgiftCommand(row, data);
  if (wrong) return { status: 400, json: { error: wrong } };
  const card = costcoCard(data);
  if (!card) return { status: 400, json: { error: 'card fields are not valid' } };
  // The command's own payload says whether this is a dry run, never the result.
  if (costcoPayloadInfo(row!.payload)!.dryRun) return { status: 200, json: { ok: true, dryRun: true, cards: 1 } };
  const page = files.find(f => f.role === 'page');
  return deps.saveCard(userId, data.orderId as number, card, page ? parseEgiftImage({ image: page.b64 }) : null);
}
