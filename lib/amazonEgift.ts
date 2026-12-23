// Amazon-bought eGift cards (amazon.com/gc/n/<id>), read by the signed amazonEgift plan (config/plans.json).
// The command is FETCH_AMAZON_EGIFT, mapped to the plan; its payload IS the plan's inputs: { orderId, linkId, link }.
// The link is a bearer secret: it lives in that payload only while the command is pending or running (the commands
// routes blank it afterwards), and no value here is logged, returned or put in an error text.

import { sniffUpload, uploadProblem } from './uploadSniff.ts';

export const FETCH_AMAZON_EGIFT = 'FETCH_AMAZON_EGIFT';
export const AMAZON_EGIFT_PLAN = 'amazonEgift';
const LINK_RE = /^https:\/\/www\.amazon\.com\/gc\/n\/[A-Za-z0-9_-]+$/;
export const isAmazonEgiftLink = (link: string) => LINK_RE.test(link);

/** What differs between the eGift plans that share one handler: the command type, the link shape, the log tag and the saved file's name. */
export type EgiftKind = { type: string; linkRe: RegExp; tag: string; file: string };
const AMAZON_KIND: EgiftKind = { type: FETCH_AMAZON_EGIFT, linkRe: LINK_RE, tag: 'amazon-egift', file: 'amazon-egift' };

/** The command for one link. Key order is fixed: hasPendingScrape finds it by its `{"orderId":N,` prefix. */
export function amazonEgiftCommand(orderId: number, linkId: number, link: string) {
  return { type: FETCH_AMAZON_EGIFT, targetBrowser: 'chrome', payload: JSON.stringify({ orderId, linkId, link }) };
}
/** Text a pending or running command for this link carries in its payload (key order is fixed by amazonEgiftCommand). */
export const amazonEgiftLinkMarker = (linkId: number) => `"linkId":${linkId},`;
export const amazonEgiftPayloadPrefix = (orderId: number) => `{"orderId":${orderId},`;

/** The payload text without its link (and the CashStar plan's email), for a finished command. Anything that is not an object comes back as it was. */
export function scrubEgiftPayload(payload: string | null): string | null {
  if (!payload) return payload;
  try {
    const p = JSON.parse(payload) as Record<string, unknown> | null;
    if (!p || typeof p !== 'object' || Array.isArray(p) || !('link' in p)) return payload;
    const { link: _link, email: _email, ...rest } = p;
    return JSON.stringify(rest);
  } catch { return payload; }
}

type Cmd = { type: string; payload: string | null; status: string } | null;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** The result must come from a running amazonEgift command for the same order and link. Returns an error text, or null. */
export function checkAmazonEgiftCommand(row: Cmd, data: Record<string, unknown>, kind: EgiftKind = AMAZON_KIND): string | null {
  if (!row) return 'unknown command';
  if (row.status !== 'running') return 'command is not running';
  if (row.type !== kind.type) return 'command is for another plan';
  let p: Record<string, unknown> | null = null;
  try { p = row.payload ? JSON.parse(row.payload) : null; } catch { return 'command payload is not valid'; }
  if (!p || typeof p !== 'object' || !int(p.orderId) || !int(p.linkId)) return 'command payload is not valid';
  if (typeof p.link !== 'string' || !kind.linkRe.test(p.link)) return 'link is not valid';
  if (data.orderId !== p.orderId || data.linkId !== p.linkId) return 'ids do not match the command';
  return null;
}

export type EgiftDeps = {
  findCommand: (id: number) => Promise<Cmd>;
  orderVisibleTo: (orderId: number, userId: number) => Promise<boolean>;
  findLink: (orderId: number, linkId: number) => Promise<{ status: string; giftCardId: number | null } | null>;
  saveFile: (orderId: number, bytes: Uint8Array, ext: string) => Promise<string>;
  commitCapture: (a: {
    orderId: number; linkId: number; merchant: string; value: number; giftCardId: number | null;
    cardNumber: string; pin: string | null; files: { filename: string; originalName: string; mimeType: string }[];
  }) => Promise<number>;
  /** Fire and forget once the card is saved: reads the saved image for the card's face value. Must not throw. */
  afterCapture?: (orderId: number, giftCardId: number, image: { filename: string; mimeType: string } | null) => void;
};
type Answer = { status: number; json: Record<string, unknown> };
const NUM_RE = /^[A-Za-z0-9-]{4,64}$/;
const PIN_RE = /^[A-Za-z0-9]{2,32}$/;

/** Saves what the plan read onto the order's pending card, as POST /api/extension/mgcp does for a link with a card. */
export async function saveAmazonEgift(
  deps: EgiftDeps, userId: number, commandId: number | null, data: Record<string, unknown>, files: readonly { role: string; b64: string }[], kind: EgiftKind = AMAZON_KIND,
): Promise<Answer> {
  const row = commandId == null ? null : await deps.findCommand(commandId);
  const wrong = checkAmazonEgiftCommand(row, data, kind);
  if (wrong) return { status: 400, json: { error: wrong } };
  const orderId = data.orderId as number;
  const linkId = data.linkId as number;
  const cardNumber = typeof data.cardNumber === 'string' ? data.cardNumber.replace(/\s+/g, '') : '';
  const pin = typeof data.pin === 'string' ? data.pin.replace(/\s+/g, '') : '';
  // A real card number has digits and a real PIN has at least one: this refuses a sentence of page text.
  // A vcdelivery card is one alphanumeric code with no PIN (read from its own selector), so it needs no four digits; activationspot keeps the stricter rule.
  const vc = data.issuer === 'vcdelivery';
  // Which field failed, with its length and character classes only (never the value), so a wrong selector or format can be told apart.
  const shape = (v: string) => `len=${v.length} digits=${(v.match(/\d/g) ?? []).length} letters=${(v.match(/[A-Za-z]/g) ?? []).length} dashes=${(v.match(/-/g) ?? []).length} other=${(v.match(/[^A-Za-z0-9-]/g) ?? []).length}`;
  const numBad = vc ? !/^[A-Za-z0-9-]{8,64}$/.test(cardNumber) : !NUM_RE.test(cardNumber) || (cardNumber.match(/\d/g) ?? []).length < 4;
  const pinBad = vc ? !!pin : !!pin && (!PIN_RE.test(pin) || !/\d/.test(pin));
  if (numBad || pinBad) {
    console.error(`[${kind.tag}] refused${vc ? ' (vcdelivery)' : ''}: ${numBad ? `cardNumber ${shape(cardNumber)}` : ''}${numBad && pinBad ? '; ' : ''}${pinBad ? `pin ${shape(pin)}` : ''}`);
    return { status: 400, json: { error: 'card fields are not valid' } };
  }
  if (!(await deps.orderVisibleTo(orderId, userId))) return { status: 404, json: { error: 'Not found' } };
  const link = await deps.findLink(orderId, linkId);
  if (!link || link.giftCardId == null) return { status: 404, json: { error: 'Not found' } };
  if (link.status === 'captured') return { status: 409, json: { error: 'Already captured' } };

  const saved: { filename: string; originalName: string; mimeType: string }[] = [];
  for (const f of files.filter(x => x.role === 'page')) {
    const bytes = new Uint8Array(Buffer.from(f.b64, 'base64'));
    const bad = uploadProblem(bytes);
    if (bad) return { status: 400, json: { error: `page: ${bad}` } };
    const type = sniffUpload(bytes)!;
    saved.push({ filename: await deps.saveFile(orderId, bytes, type.ext), originalName: `${kind.file}${type.ext}`, mimeType: type.mime });
  }
  // merchant and value are ignored for a card that exists (it keeps the brand and face value from the email).
  const giftCardId = await deps.commitCapture({ orderId, linkId, merchant: '', value: 0, giftCardId: link.giftCardId, cardNumber, pin: pin || null, files: saved });
  deps.afterCapture?.(orderId, giftCardId, saved[0] ?? null);
  return { status: 200, json: { ok: true, giftCardId, files: saved.length } };
}

/** Queues a capture for every pending Amazon link that has none waiting or running (per-link dedupe). Returns how many. */
export async function queueEgiftLinks(deps: {
  pending: () => Promise<{ id: number; orderId: number; link: string }[]>;
  isActive: (linkId: number) => Promise<boolean>;
  queue: (orderId: number, linkId: number, link: string) => Promise<void>;
}): Promise<number> {
  let n = 0;
  for (const l of await deps.pending()) {
    if (await deps.isActive(l.id)) continue;
    await deps.queue(l.orderId, l.id, l.link);
    n++;
  }
  return n;
}
