// Uber eGift cards (uber.com/gifts/redeem?transactionId=...), read by the signed uberEgift plan (config/plans.json).
// The sidecar reads them first; when it meets a bot check or cannot reach the card it hands the order over, and one
// FETCH_UBER_EGIFT command per link is queued for the browser extension. The payload IS the plan's inputs:
// { orderId, linkId, link }. The link is a bearer secret: it lives in that payload only while the command is pending
// or running (the commands routes blank it afterwards), and no value here is logged, returned or put in an error text.

import { sniffUpload, uploadProblem } from './uploadSniff.ts';
import { parseMgcpLink } from './mgcpLinkParse.ts';
import type { EgiftDeps } from './amazonEgift.ts';

export const FETCH_UBER_EGIFT = 'FETCH_UBER_EGIFT';
export const UBER_EGIFT_PLAN = 'uberEgift';

/** The command for one link. Key order is fixed: the queue finds an open one by its `{"orderId":N,"linkId":M,` prefix. */
export function uberEgiftCommand(orderId: number, linkId: number, link: string) {
  return { type: FETCH_UBER_EGIFT, targetBrowser: 'chrome', payload: JSON.stringify({ orderId, linkId, link }) };
}
export const uberEgiftPayloadPrefix = (orderId: number, linkId: number) => `{"orderId":${orderId},"linkId":${linkId},`;
export const isUberLink = (link: string) => link.startsWith('https://www.uber.com/');

type Cmd = { type: string; payload: string | null; status: string } | null;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** The result must come from a running uberEgift command for the same order and link. Returns an error text, or null. */
export function checkUberEgiftCommand(row: Cmd, data: Record<string, unknown>): string | null {
  if (!row) return 'unknown command';
  if (row.status !== 'running') return 'command is not running';
  if (row.type !== FETCH_UBER_EGIFT) return 'command is for another plan';
  let p: Record<string, unknown> | null = null;
  try { p = row.payload ? JSON.parse(row.payload) : null; } catch { return 'command payload is not valid'; }
  if (!p || typeof p !== 'object' || !int(p.orderId) || !int(p.linkId)) return 'command payload is not valid';
  if (typeof p.link !== 'string' || !parseMgcpLink(p.link).ok || !isUberLink(p.link)) return 'link is not valid';
  if (data.orderId !== p.orderId || data.linkId !== p.linkId) return 'ids do not match the command';
  return null;
}

/** Merchant (the page title minus a trailing "eGift Card"), face value, number and PIN; null if the merchant, value or number is missing. */
export function parseUberCard(t: { cardNumber?: unknown; pin?: unknown; value?: unknown; title?: unknown }) {
  const m = /^\s*(?:one\s*4\s*all\s+)?(.+?)\s+e-?gift\s*card\s*$/i.exec(String(t.title ?? ''));
  const merchant = m ? m[1].replace(/\s+/g, ' ').trim() : '';
  const value = Number(String(t.value ?? '').replace(/[^0-9.]/g, ''));
  const cardNumber = String(t.cardNumber ?? '').replace(/\s+/g, '');
  const pin = String(t.pin ?? '').replace(/^\s*pin\s*:?/i, '').replace(/\s+/g, '');
  return merchant && cardNumber && Number.isFinite(value) && value > 0 && value < 100_000 ? { merchant, value, cardNumber, pin } : null;
}

type Answer = { status: number; json: Record<string, unknown> };
const NUM_RE = /^[A-Za-z0-9-]{4,64}$/;
const PIN_RE = /^[A-Za-z0-9]{2,32}$/;

/** Saves what the plan read as a new card on the order, as POST /api/extension/mgcp does for an Uber link. */
export async function saveUberEgift(
  deps: EgiftDeps, userId: number, commandId: number | null, data: Record<string, unknown>, files: readonly { role: string; b64: string }[],
): Promise<Answer> {
  const row = commandId == null ? null : await deps.findCommand(commandId);
  const wrong = checkUberEgiftCommand(row, data);
  if (wrong) return { status: 400, json: { error: wrong } };
  const orderId = data.orderId as number;
  const linkId = data.linkId as number;
  const card = parseUberCard(data);
  if (!card || !NUM_RE.test(card.cardNumber) || (card.pin && !PIN_RE.test(card.pin))) return { status: 400, json: { error: 'card fields are not valid' } };
  if (!(await deps.orderVisibleTo(orderId, userId))) return { status: 404, json: { error: 'Not found' } };
  const link = await deps.findLink(orderId, linkId);
  if (!link) return { status: 404, json: { error: 'Not found' } };
  if (link.status === 'captured') return { status: 409, json: { error: 'Already captured' } };

  const saved: { filename: string; originalName: string; mimeType: string }[] = [];
  for (const f of files.filter(x => x.role === 'page')) {
    const bytes = new Uint8Array(Buffer.from(f.b64, 'base64'));
    const bad = uploadProblem(bytes);
    if (bad) return { status: 400, json: { error: `page: ${bad}` } };
    const type = sniffUpload(bytes)!;
    saved.push({ filename: await deps.saveFile(orderId, bytes, type.ext), originalName: `uber-egift${type.ext}`, mimeType: type.mime });
  }
  const giftCardId = await deps.commitCapture({
    orderId, linkId, merchant: card.merchant, value: card.value, giftCardId: link.giftCardId, cardNumber: card.cardNumber, pin: card.pin || null, files: saved,
  });
  return { status: 200, json: { ok: true, giftCardId, files: saved.length } };
}
