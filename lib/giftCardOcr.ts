/**
 * Client for the gift-card OCR sidecar (`giftcard-ocr/`).
 *
 * DORMANT ON PURPOSE. Nothing in the app calls this. It exists so the capability
 * is deployable and exercisable while the user flow is still undecided — see
 * giftcard-ocr/README.md for what that decision involves.
 *
 * Two independent things have to be true before a single byte leaves this
 * process:
 *   1. `GIFTCARD_OCR_ENABLED` is exactly "true" (unset/anything else = off), and
 *   2. some caller actually invokes one of these functions — no timer, no
 *      route, no sync loop does.
 *
 * With the flag unset, `readGiftCardImage` throws before constructing a request,
 * so the service does not need to exist and no network call is attempted.
 */

/** Thrown when OCR is invoked while the feature flag is off. */
export class GiftCardOcrDisabledError extends Error {
  constructor() {
    super('Gift-card OCR is disabled (GIFTCARD_OCR_ENABLED=false)');
    this.name = 'GiftCardOcrDisabledError';
  }
}

export type GiftCardOcrVariantResult = {
  variant: string;
  elapsed_s: number;
  n_boxes: number;
  candidates: string[];
  /** Every string the recogniser read, for auditing a flag after the fact. */
  texts: string[];
};

/**
 * Where a candidate was found, as fractions (0..1) of the image. The service
 * returns fractions rather than pixels because the UI renders the original
 * upload, which is a different size from whatever the variant rendered to.
 */
export type GiftCardOcrRegion = {
  x: number;
  y: number;
  w: number;
  h: number;
  variant: string;
};

export type GiftCardOcrCandidate = {
  /** Normalised candidate code (A-Z0-9 only). */
  pin: string;
  /** Which preprocessing variants produced it. */
  variants: string[];
  /** variants.length — how many variants agreed. */
  agreement: number;
  region?: GiftCardOcrRegion | null;
  /** How many variants ran on the image this came from; set when images are pooled, so "N of M" stays per image. */
  variantCount?: number;
};

export type GiftCardOcrResult = {
  ok: true;
  model_set: string;
  long_edge: number;
  elapsed_s: number;
  variants: GiftCardOcrVariantResult[];
  candidates: GiftCardOcrCandidate[];
  /** Every recognised string across every variant. */
  texts: string[];
  /** Each recognised line's box [x0,y0,x1,y1] as fractions of the frame it was read in. */
  boxes?: { text: string; box: [number, number, number, number] }[];
  /** Candidates every variant produced — the high-confidence subset. */
  consensus: string[];
  windows?: string[];
};

export type GiftCardOcrHealth = {
  ok: boolean;
  service: string;
  model_set: string;
  long_edge: number;
  variants: string[];
  model_loaded: boolean;
  heif_support: boolean;
  max_bytes: number;
};

/**
 * The single gate. On by default: the OCR process ships inside the app
 * container (docker/supervisord.conf), so there is nothing extra to deploy.
 * Set GIFTCARD_OCR_ENABLED=false to switch every OCR route and the photo
 * matcher off.
 */
export function isGiftCardOcrEnabled(): boolean {
  return process.env.GIFTCARD_OCR_ENABLED !== 'false';
}

/**
 * Gate for every OCR route. Returns a 404 (not a 403) when the flag is off, so
 * a deployment with OCR disabled is indistinguishable from one where these
 * routes were never built — nothing to probe, nothing to discover.
 */
export function giftCardOcrGate(): Response | null {
  if (!isGiftCardOcrEnabled()) return new Response('Not found', { status: 404 });
  return null;
}

/**
 * Re-map a candidate region for a display rotation of 0/90/180/270 degrees
 * clockwise. OCR runs on the EXIF-normalised image; OrderAttachment carries an
 * extra user-chosen `rotation` for display, and without this the highlight box
 * would land on the wrong part of a sideways photo.
 */
export function rotateRegion(r: GiftCardOcrRegion, rotation: number): GiftCardOcrRegion {
  const deg = ((rotation % 360) + 360) % 360;
  if (deg === 90) return { ...r, x: 1 - r.y - r.h, y: r.x, w: r.h, h: r.w };
  if (deg === 180) return { ...r, x: 1 - r.x - r.w, y: 1 - r.y - r.h };
  if (deg === 270) return { ...r, x: r.y, y: 1 - r.x - r.w, w: r.h, h: r.w };
  return r;
}

/** Base URL of the OCR container. Only meaningful when the flag is on. */
export function giftCardOcrUrl(): string {
  return (process.env.GIFTCARD_OCR_URL || 'http://localhost:8080').replace(/\/+$/, '');
}

/** `timeoutMs` also goes to the service as a deadline: a read still queued when
 *  the app stops waiting is dropped there instead of run for nobody. */
function ocrHeaders(timeoutMs: number): Record<string, string> {
  const secret = process.env.GIFTCARD_OCR_SECRET;
  return { ...(secret ? { 'X-OCR-Secret': secret } : {}), 'X-OCR-Deadline': String(Date.now() + timeoutMs) };
}

/**
 * POST to the OCR service, through the job queue when `GIFTCARD_OCR_QUEUE_URL` is set (same bodies and status
 * codes; the queue's `/api/ocr` and `/api/ocr/orient` mirror `/ocr` and `/orient`, token in
 * `GIFTCARD_OCR_QUEUE_TOKEN`). Only a connection failure to the queue falls back, once, to the local service: a
 * queue answer of any status, including its 504, is returned as is, and so is a timeout on our side.
 */
export async function ocrPost(route: 'ocr' | 'orient', qs: string, body: FormData, timeoutMs: number): Promise<Response> {
  const queue = (process.env.GIFTCARD_OCR_QUEUE_URL || '').replace(/\/+$/, '');
  const send = (base: string, path: string, extra: Record<string, string>) =>
    fetch(`${base}${path}${qs ? `?${qs}` : ''}`, {
      method: 'POST',
      headers: { ...ocrHeaders(timeoutMs), ...extra },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  if (queue) {
    const token = process.env.GIFTCARD_OCR_QUEUE_TOKEN;
    try {
      // The service's own secret stays with the service: blank it for the queue.
      return await send(queue, route === 'ocr' ? '/api/ocr' : '/api/ocr/orient', { 'X-OCR-Secret': '', ...(token ? { Authorization: `Bearer ${token}` } : {}) });
    } catch (e) {
      if ((e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError') throw e;
    }
  }
  return send(giftCardOcrUrl(), `/${route}`, {});
}

/**
 * OCR one gift-card image.
 *
 * Returns every candidate with the variants that produced it rather than a
 * single answer: the ensemble's value is that agreement across variants is the
 * confidence signal, and collapsing it here would throw that away before any
 * caller could use it.
 *
 * @throws GiftCardOcrDisabledError when the feature flag is off.
 */
export async function readGiftCardImage(
  image: Uint8Array | ArrayBuffer | Blob,
  opts: {
    filename?: string;
    contentType?: string;
    /** Override the service's configured variant list. */
    variants?: string[];
    /** Also return every PIN-length window of the page text (noisy fallback). */
    includeWindows?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<GiftCardOcrResult> {
  if (!isGiftCardOcrEnabled()) throw new GiftCardOcrDisabledError();

  const params = new URLSearchParams();
  if (opts.variants?.length) params.set('variants', opts.variants.join(','));
  if (opts.includeWindows) params.set('include_windows', 'true');
  const qs = params.toString();

  const blob = image instanceof Blob
    ? image
    : new Blob([image as BlobPart], { type: opts.contentType || 'application/octet-stream' });
  const form = new FormData();
  form.append('file', blob, opts.filename || 'card.jpg');

  // One photo takes about 130 s on the service's two CPUs, and a read that
  // overlaps another takes about twice that, so the wait covers two at once.
  const timeoutMs = opts.timeoutMs ?? 420_000;
  const res = await ocrPost('ocr', qs, form, timeoutMs);

  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`OCR service returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || !(body as { ok?: boolean }).ok) {
    const err = (body as { error?: string }).error || `HTTP ${res.status}`;
    throw new Error(`OCR service error: ${err}`);
  }
  return body as GiftCardOcrResult;
}

/**
 * Which way to turn a photo so its text reads upright: `rotation` is the
 * clockwise turn (0/90/180/270), `score` the classifier's confidence. Null when
 * the service is older than the /orient endpoint or the call fails, so callers
 * fall back to reading it as-is.
 */
export async function orientGiftCardImage(
  image: Uint8Array | ArrayBuffer,
  opts: { filename?: string; contentType?: string; timeoutMs?: number } = {},
): Promise<{ rotation: number; score: number } | null> {
  if (!isGiftCardOcrEnabled()) return null;
  const form = new FormData();
  form.append('file', new Blob([image as BlobPart], { type: opts.contentType || 'application/octet-stream' }), opts.filename || 'card.jpg');
  try {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const res = await ocrPost('orient', '', form, timeoutMs);
    if (!res.ok) return null;
    const body = (await res.json()) as { ok?: boolean; rotation?: number; score?: number };
    if (!body.ok || ![0, 90, 180, 270].includes(body.rotation as number)) return null;
    return { rotation: body.rotation as number, score: Number(body.score) || 0 };
  } catch {
    return null;
  }
}

/** Liveness/config probe for the OCR container. Same flag gate. */
export async function giftCardOcrHealth(timeoutMs = 10_000): Promise<GiftCardOcrHealth> {
  if (!isGiftCardOcrEnabled()) throw new GiftCardOcrDisabledError();
  const res = await fetch(`${giftCardOcrUrl()}/health`, {
    headers: ocrHeaders(timeoutMs),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`OCR service health check failed: HTTP ${res.status}`);
  return (await res.json()) as GiftCardOcrHealth;
}
