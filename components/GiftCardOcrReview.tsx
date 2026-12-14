'use client';

/**
 * The gift-card OCR review screen (see app/orders/[id]/giftcard-ocr/page.tsx,
 * which gates it behind the feature flag).
 *
 * Two panes because there are two questions, and they have different answers:
 *
 *  - VERIFICATION (top): cards that already have a code. OCR is a cross-check
 *    here. CONFIRMED is quiet, MISMATCH/WRONG_CARD are the flag, and NO_READ /
 *    NOT_APPLICABLE are deliberately NOT flags — 12 of 28 images in the
 *    measured set produced no DB match, and some of those were Costco receipts
 *    rather than cards. Styling them like errors is how a flag gets ignored.
 *
 *  - ENTRY (below): codes read that this order does not have. Editable, opt-in
 *    per code, and never saved without the user pressing the button. Several
 *    codes on one image is the normal case, not an edge case — one image in
 *    the measured set carries two distinct 16-digit codes — so every code gets
 *    its own row rather than there being one input per image.
 *
 * Pre-selection follows inter-variant agreement, which is free confidence
 * information already in the response: both variants read it identically ->
 * pre-selected; they disagree -> shown, not pre-selected, user decides.
 */

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { parseSse } from '@/lib/sseParse';
import { mergeRereadImage } from '@/lib/giftCardOcrMerge';
import { canonicalGiftBrand } from '@/lib/giftBrand';
import { nearSavedCode } from '@/lib/giftCardOcrApply';

type Region = { x: number; y: number; w: number; h: number; variant: string };
type Candidate = { pin: string; agreement: number; variants: string[]; region?: Region | null };

type ImageResult = {
  attachmentId: number;
  originalName: string;
  mimeType: string;
  rotation: number;
  candidates: Candidate[];
  variants: { variant: string; candidates: string[]; n_boxes: number; elapsed_s: number }[];
  receiptMarkers: string[];
  looksLikeReceipt: boolean;
  error?: string;
};

type Verdict = 'CONFIRMED' | 'MISMATCH' | 'WRONG_CARD' | 'NO_READ' | 'NOT_APPLICABLE';

type VerificationResult = {
  card: { id: number | string; label?: string };
  verdict: Verdict;
  reason: string;
  expected: string[];
  matched?: string;
  matchedAgreement?: number;
  foundElsewhere?: { pin: string; owner: string };
  nearest?: { pin: string; distance: number };
  receiptMarkers: string[];
  variants: { variant: string; candidates: string[]; nBoxes: number; elapsedS: number }[];
};

type Suggestion = {
  pin: string;
  agreement: number;
  variants: string[];
  region: Region | null;
  attachmentId: number;
  strong: boolean;
  /** The brand read off this code's own photo (on its own card, or the one brand the photo names), null when it does not settle it. */
  merchant: string | null;
  merchantFrom: 'card' | 'photo' | null;
  /** Other brands the photo names. Missing on older answers. */
  otherBrands?: string[];
  /** Pre-filled face value and where it came from (the code's own photo, the order's cards or its description). */
  value: number | null;
  valueFrom: 'photo' | 'cards' | 'order' | null;
  /** Why this read was left out of the list until a person asked to see it. */
  leftOut?: 'receipt' | 'shape' | null;
};

type Analysis = {
  order: { id: number; orderNumber: string | null; platform: string; defaultMerchant: string; merchantFrom?: 'cards' | 'order' | null };
  cards: { id: number; merchant: string; value: number; cardNumber: string; pin: string | null }[];
  images: ImageResult[];
  verification: { imageCount: number; cardCount: number; flagged: number; results: VerificationResult[] };
  suggestions: Suggestion[];
  leftOut?: Suggestion[];
  truncated: { total: number; analysed: number } | null;
};

type Row = Omit<Suggestion, 'value' | 'merchant'> & {
  selected: boolean;
  value: string;
  /** The value the row started with, so the hint goes away once a person changes it. */
  prefilledValue: string;
  merchant: string;
  /** The brand as read off the photo, kept so the notes stay true after the box is edited. */
  readBrand: string | null;
  code: string;
  pinField: string;
  /** The saved code on this order this read is a near miss of, if any. */
  nearSaved: string | null;
};

function rowFrom(s: Suggestion, cards: Analysis['cards']): Row {
  const nearSaved = nearSavedCode(s.pin, cards.flatMap(c => [c.cardNumber, c.pin]));
  return {
    ...s,
    // Agreement across both variants is the strong signal; only that gets
    // a tick by default. Anything the variants disagreed on is presented
    // unselected so the user has to make the call.
    selected: s.strong && !nearSaved,
    nearSaved,
    code: s.pin,
    pinField: '',
    // This code's own read; the order's brand is only offered as a button.
    merchant: s.merchant ?? '',
    readBrand: s.merchant,
    value: s.value != null ? String(s.value) : '',
    prefilledValue: s.value != null ? String(s.value) : '',
  };
}

const VERDICT_STYLE: Record<Verdict, { label: string; cls: string }> = {
  CONFIRMED: { label: 'Confirmed', cls: 'bg-green-100 text-green-800 border-green-300' },
  MISMATCH: { label: 'Mismatch', cls: 'bg-red-100 text-red-800 border-red-300' },
  WRONG_CARD: { label: 'Wrong record?', cls: 'bg-amber-100 text-amber-900 border-amber-300' },
  NO_READ: { label: 'No read', cls: 'bg-gray-100 text-gray-600 border-gray-300' },
  NOT_APPLICABLE: { label: 'Not a gift card', cls: 'bg-gray-100 text-gray-600 border-gray-300' },
};

/**
 * Magnified crop of one candidate's region, so verifying a code does not mean
 * opening the file in another tab. Padded by 40% of the region on each axis for
 * context — a bare bounding box around 16 characters is hard to place on a card.
 * Drawn at the photo's own proportions (a fixed-size box stretched the text out
 * of shape); a click opens the whole photo.
 */
function ZoomInset({ src, region }: { src: string; region: Region }) {
  const [size, setSize] = useState<[number, number] | null>(null);
  const padX = Math.min(0.45, region.w * 0.4);
  const padY = Math.min(0.45, region.h * 1.5);
  const x = Math.max(0, region.x - padX);
  const y = Math.max(0, region.y - padY);
  const w = Math.min(1 - x, region.w + padX * 2);
  const h = Math.min(1 - y, region.h + padY * 2);
  if (!(w > 0 && h > 0)) return null;
  return (
    <a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      title="Open the whole photo"
      className="block relative w-full overflow-hidden rounded border border-gray-300 bg-gray-50"
      style={{ aspectRatio: size ? `${w * size[0]} / ${h * size[1]}` : '4 / 1' }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt=""
        onLoad={e => setSize([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])}
        className="absolute max-w-none"
        style={{ width: `${100 / w}%`, height: `${100 / h}%`, left: `${(-x / w) * 100}%`, top: `${(-y / h) * 100}%` }}
      />
    </a>
  );
}

type Progress = { done: number; total: number; name: string };

// Reads the streamed analysis: progress events while it runs, then the result.
// A non-stream reply (e.g. Cloudflare's HTML 524 page) is a short error, not a JSON parse failure.
async function readStream(url: string, onProgress: (p: Progress) => void): Promise<Analysis> {
  const res = await fetch(url);
  if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
    const body = res.headers.get('content-type')?.includes('json') ? await res.json().catch(() => null) : null;
    throw new Error(body?.error || `Read failed (HTTP ${res.status})`);
  }
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const { events, rest } = parseSse(buf + dec.decode(value, { stream: true }));
    buf = rest;
    for (const ev of events as { progress?: Progress; result?: Analysis; error?: string }[]) {
      if (ev.progress) onProgress(ev.progress);
      if (ev.error) throw new Error(ev.error);
      if (ev.result) return ev.result;
    }
  }
  throw new Error('Read failed (connection closed early)');
}

export default function GiftCardOcrReview({ orderId }: { orderId: number }) {
  const [data, setData] = useState<Analysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [focus, setFocus] = useState<{ attachmentId: number; region: Region } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  // The photo being read again on its own, if any.
  const [rereading, setRereading] = useState<number | null>(null);
  const busy = loading || rereading != null;
  // The order's photos, listed before any read so one photo can be read on its own (a full read takes minutes per photo).
  const [photos, setPhotos] = useState<{ id: number; originalName: string }[]>([]);
  useEffect(() => {
    fetch(`/api/orders/${orderId}/attachments`)
      .then(r => (r.ok ? r.json() : []))
      .then((list: { id: number; originalName: string; mimeType: string }[]) =>
        setPhotos(list.filter(a => a.mimeType.startsWith('image/')).map(({ id, originalName }) => ({ id, originalName }))))
      .catch(() => setPhotos([]));
  }, [orderId]);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setElapsed(e => e + 1), 1000);
    return () => { clearInterval(t); setElapsed(0); setProgress(null); };
  }, [busy]);

  const previewUrl = (attachmentId: number) =>
    `/api/giftcard-ocr/orders/${orderId}/preview/${attachmentId}`;

  const analyse = useCallback(async () => {
    setLoading(true);
    setError(null);
    setSaved(null);
    try {
      const analysis = await readStream(`/api/giftcard-ocr/orders/${orderId}?stream=1`, setProgress);
      setData(analysis);
      setRows(analysis.suggestions.map(s => rowFrom(s, analysis.cards)));
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  // Reads one photo (again) and folds the answer into what is on screen. Rows
  // for the other photos are left as the person has them; the verification is
  // kept, since it came from all the photos. With nothing read yet, that photo's
  // read is the whole screen.
  async function rereadOne(attachmentId: number) {
    setRereading(attachmentId);
    setError(null);
    setSaved(null);
    try {
      const one = await readStream(`/api/giftcard-ocr/orders/${orderId}?attachment=${attachmentId}&stream=1`, setProgress);
      const merged = data ? mergeRereadImage(data, one) : one;
      setData(merged);
      setRows(prev => [
        ...prev.filter(r => r.attachmentId !== attachmentId),
        ...merged.suggestions.filter(s => s.attachmentId === attachmentId).map(s => rowFrom(s, merged.cards)),
      ]);
    } catch (e) {
      setError(String(e));
    } finally {
      setRereading(null);
    }
  }

  // Note the absence of a mount effect here: nothing runs until the user
  // presses "Read photos". OCR is roughly a minute of CPU per image on a
  // shared box, and this screen must never do work that was not asked for.

  function update(i: number, patch: Partial<Row>) {
    setRows(prev => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }

  async function save() {
    const chosen = rows.filter(r => r.selected);
    if (!chosen.length) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/giftcard-ocr/orders/${orderId}/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          codes: chosen.map(r => ({
            cardNumber: r.code,
            pin: r.pinField || null,
            merchant: r.merchant,
            value: Number(r.value),
            // What OCR proposed, so the saved row can record whether the user
            // accepted it unchanged or corrected it. Never used as the code.
            suggested: r.pin,
            agreement: r.agreement,
            // The photo it was read from, so it gets linked to the new card.
            attachmentId: r.attachmentId,
          })),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      const skipped = (body.skipped ?? []) as { cardNumber: string; reason: string }[];
      setSaved(
        `Saved ${body.created?.length ?? 0} card(s)`
        + (skipped.length ? ` — skipped ${skipped.length}: ${skipped.map(s => `${s.cardNumber} (${s.reason})`).join(', ')}` : ''),
      );
      // Not analyse(): that reads every photo again, minutes through the queue.
      setRows(prev => prev.filter(r => !r.selected));
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }

  const selectedCount = rows.filter(r => r.selected).length;
  const unshown = (data?.leftOut ?? []).filter(s => !rows.some(r => r.pin === s.pin));
  const incomplete = rows.some(r => r.selected && (!r.code.trim() || !r.merchant.trim() || !(Number(r.value) > 0)));

  return (
    <div className="max-w-6xl mx-auto p-4 space-y-6">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-semibold">Gift-card OCR</h1>
          <p className="text-sm text-gray-600">
            Order <Link href={`/orders/${orderId}`} className="underline">#{orderId}</Link>
            {data?.order.orderNumber ? ` · ${data.order.orderNumber}` : ''}
          </p>
        </div>
        <button
          onClick={analyse}
          disabled={busy}
          className="px-4 py-2 rounded bg-blue-600 text-white disabled:opacity-50"
        >
          {loading ? 'Reading photos…' : data ? 'Re-read photos' : 'Read photos'}
        </button>
        {busy && (
          <p className="w-full text-sm text-gray-600">
            {progress ? `Reading photo ${progress.done + 1} of ${progress.total} · ${progress.name} · ${elapsed} s` : `Starting · ${elapsed} s`}
          </p>
        )}
      </div>

      <p className="text-xs text-gray-500 border-l-2 border-gray-300 pl-3">
        OCR never saves a code on its own. Below is what it read; nothing is written
        until you press Save, and the stored code is whatever is in the box at that
        moment — not what OCR suggested.
      </p>

      {error && <div className="p-3 rounded bg-red-50 text-red-800 text-sm">{error}</div>}
      {saved && <div className="p-3 rounded bg-green-50 text-green-800 text-sm">{saved}</div>}

      {!data && !loading && (
        <section className="space-y-2">
          <p className="text-sm text-gray-500">
            Nothing read yet. Read all photos above, or read one photo below.
          </p>
          {photos.map(p => (
            <div key={p.id} className="flex items-center gap-3 border rounded p-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={previewUrl(p.id)} alt="" loading="lazy" className="h-16 w-16 object-cover rounded" />
              <span className="text-sm flex-1">{p.originalName}</span>
              <button
                type="button"
                onClick={() => rereadOne(p.id)}
                disabled={busy}
                className="px-2 py-1 rounded border border-gray-500 text-xs text-gray-100 hover:bg-gray-800 disabled:opacity-50"
              >
                {rereading === p.id ? 'Reading…' : 'Read this photo'}
              </button>
            </div>
          ))}
        </section>
      )}

      {data?.truncated && (
        <div className="p-3 rounded bg-amber-50 text-amber-900 text-sm">
          This order has {data.truncated.total} photos; only the first {data.truncated.analysed} were read.
        </div>
      )}

      {data && (
        <>
          {/* ---- flow A: cross-check entered codes ------------------------ */}
          <section className="space-y-2">
            <h2 className="text-lg font-medium">
              Entered codes ({data.verification.cardCount})
              {data.verification.flagged > 0 && (
                <span className="ml-2 text-sm text-red-700">{data.verification.flagged} to look at</span>
              )}
            </h2>
            {!data.verification.results.length && (
              <p className="text-sm text-gray-500">No cards on this order yet.</p>
            )}
            <div className="space-y-2">
              {data.verification.results.map(r => {
                const style = VERDICT_STYLE[r.verdict];
                return (
                  <details key={String(r.card.id)} className={`rounded border p-3 text-sm ${style.cls}`}>
                    <summary className="cursor-pointer flex items-center gap-3 flex-wrap">
                      <span className="font-medium">{style.label}</span>
                      <span className="font-mono">{r.expected[0] ?? '—'}</span>
                      <span className="opacity-80">{r.card.label}</span>
                      <span className="opacity-70">{r.reason}</span>
                    </summary>
                    <div className="mt-3 space-y-1 text-xs opacity-90">
                      {r.foundElsewhere && (
                        <p>Read <span className="font-mono">{r.foundElsewhere.pin}</span>, which belongs to {r.foundElsewhere.owner}.</p>
                      )}
                      {r.nearest && (
                        <p>
                          Closest read: <span className="font-mono">{r.nearest.pin}</span>{' '}
                          ({r.nearest.distance} character{r.nearest.distance === 1 ? '' : 's'} different).
                          {' '}Shown for context only — it did not affect the verdict.
                        </p>
                      )}
                      {r.receiptMarkers.length > 0 && (
                        <p>Receipt wording found: {r.receiptMarkers.join(', ')}</p>
                      )}
                      <div>
                        <p className="font-medium mt-2">What each variant read</p>
                        {r.variants.map((v, i) => (
                          <p key={`${v.variant}-${i}`} className="font-mono">
                            {v.variant}: {v.candidates.length ? v.candidates.join(', ') : '(nothing code-shaped)'}
                            {' '}· {v.nBoxes} boxes · {v.elapsedS}s
                          </p>
                        ))}
                      </div>
                    </div>
                  </details>
                );
              })}
            </div>
          </section>

          {/* ---- the photos ---------------------------------------------- */}
          <section className="space-y-4">
            <h2 className="text-lg font-medium">Photos ({data.images.length})</h2>
            {!data.images.length && <p className="text-sm text-gray-500">No image attachments on this order.</p>}
            {data.images.map(img => (
              <div key={img.attachmentId} className="border rounded p-3 space-y-2">
                <div className="flex items-baseline justify-between gap-3 flex-wrap">
                  <span className="font-medium text-sm">{img.originalName}</span>
                  <span className="text-xs text-gray-500">
                    {img.variants.map(v => `${v.variant} ${v.elapsed_s}s`).join(' · ')}
                  </span>
                  <button
                    type="button"
                    onClick={() => rereadOne(img.attachmentId)}
                    disabled={busy || saving}
                    className="px-2 py-1 rounded border border-gray-500 text-xs text-gray-100 hover:bg-gray-800 disabled:opacity-50"
                  >
                    {rereading === img.attachmentId ? 'Reading…' : 'Re-read'}
                  </button>
                </div>

                {img.error && <p className="text-sm text-red-700">Could not read: {img.error}</p>}

                {/* Not an error state and not an empty form — some uploads are
                    genuinely receipts, and saying so plainly is the point. */}
                {img.looksLikeReceipt && !img.candidates.length && (
                  <p className="text-sm text-gray-600 bg-gray-50 rounded p-2">
                    This looks like a receipt rather than a gift card
                    ({img.receiptMarkers.join(', ')}). Nothing to enter here.
                  </p>
                )}
                {!img.looksLikeReceipt && !img.candidates.length && !img.error && (
                  <p className="text-sm text-gray-600 bg-gray-50 rounded p-2">
                    Nothing code-shaped was found in this photo.
                  </p>
                )}

                <div className="relative inline-block max-w-full">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={previewUrl(img.attachmentId)}
                    alt={img.originalName}
                    className="max-w-full rounded"
                  />
                  {img.candidates.map(c => c.region && (
                    <button
                      key={c.pin}
                      type="button"
                      onClick={() => setFocus({ attachmentId: img.attachmentId, region: c.region! })}
                      title={c.pin}
                      className="absolute border-2 border-yellow-400 bg-yellow-300/20 hover:bg-yellow-300/40"
                      style={{
                        left: `${c.region.x * 100}%`,
                        top: `${c.region.y * 100}%`,
                        width: `${c.region.w * 100}%`,
                        height: `${c.region.h * 100}%`,
                      }}
                    />
                  ))}
                </div>

                {focus?.attachmentId === img.attachmentId && (
                  <div className="space-y-1">
                    <p className="text-xs text-gray-500">Zoom</p>
                    <ZoomInset src={previewUrl(img.attachmentId)} region={focus.region} />
                  </div>
                )}
              </div>
            ))}
          </section>

          {/* ---- flow B: assisted entry ---------------------------------- */}
          <section className="space-y-2">
            <h2 className="text-lg font-medium">New codes read ({rows.length})</h2>
            {!rows.length && (
              <p className="text-sm text-gray-500">
                Nothing read that is not already on this order.
              </p>
            )}
            {!!unshown.length && (
              <p className="text-sm text-gray-600">
                Left out {unshown.length} read{unshown.length === 1 ? '' : 's'} that look{unshown.length === 1 ? 's' : ''} like card wording, receipt numbers, or a shape unlike this brand&apos;s saved codes.{' '}
                <button type="button" className="underline" onClick={() => setRows(prev => [...prev, ...unshown.map(s => rowFrom(s, data?.cards ?? []))])}>
                  Show {unshown.length === 1 ? 'it' : 'them'}
                </button>
              </p>
            )}
            {rows.map((r, i) => (
              <div key={`${r.attachmentId}-${r.pin}`} className="border rounded p-3 space-y-2">
                <div className="flex items-start gap-3 flex-wrap">
                  <input
                    type="checkbox"
                    checked={r.selected}
                    onChange={e => update(i, { selected: e.target.checked })}
                    className="mt-2"
                    aria-label={`Save ${r.pin}`}
                  />
                  <div className="flex-1 min-w-[16rem] space-y-1">
                    <input
                      value={r.code}
                      onChange={e => update(i, { code: e.target.value })}
                      className="w-full border rounded px-2 py-1 font-mono"
                      aria-label="Card number"
                    />
                    <p className="text-xs text-gray-500">
                      {r.strong
                        ? `Both variants read this identically (${r.variants.join(', ')})`
                        : `Only ${r.variants.join(', ')} read this — check it before saving`}
                      {r.leftOut && ` · left out at first: ${r.leftOut === 'receipt' ? 'the photo looks like a receipt' : 'not shaped like this brand\'s saved codes'}`}
                      {r.nearSaved && <span className="text-amber-700">{` · likely a misread of the saved code ending ${r.nearSaved.slice(-4)}`}</span>}
                      {r.code !== r.pin && ' · edited'}
                    </p>
                  </div>
                  <input
                    value={r.pinField}
                    onChange={e => update(i, { pinField: e.target.value })}
                    placeholder="PIN (optional)"
                    className="border rounded px-2 py-1 font-mono w-32"
                    aria-label="PIN"
                  />
                  <input
                    value={r.merchant}
                    onChange={e => update(i, { merchant: e.target.value })}
                    placeholder="Merchant"
                    className="border rounded px-2 py-1 w-36"
                    aria-label="Merchant"
                  />
                  <input
                    value={r.value}
                    onChange={e => update(i, { value: e.target.value })}
                    placeholder="Value"
                    inputMode="decimal"
                    className="border rounded px-2 py-1 w-24"
                    aria-label="Value"
                  />
                  {r.valueFrom && r.prefilledValue !== '' && r.value === r.prefilledValue && (
                    <span className="text-xs text-gray-500" title="Pre-filled: check it against the card before saving">
                      value from {r.valueFrom === 'photo' ? 'the photo' : r.valueFrom === 'cards' ? 'this order\'s cards' : 'the order description'}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => update(i, { selected: false })}
                    className="text-xs text-gray-500 underline mt-2"
                  >
                    discard
                  </button>
                </div>
                <div className="space-y-0.5">
                  <p className="text-xs text-gray-500">
                    {r.merchantFrom === 'card' ? 'read on this card'
                      : r.merchantFrom === 'photo' ? 'read on this photo'
                      : (r.otherBrands ?? []).length >= 2 ? 'photo shows several brands' : 'not on this photo'}
                    {!r.merchantFrom && data.order.defaultMerchant && r.merchant !== data.order.defaultMerchant && (
                      <button
                        type="button"
                        onClick={() => update(i, { merchant: data.order.defaultMerchant })}
                        className="ml-2 underline text-gray-600"
                      >
                        Use {data.order.defaultMerchant}
                      </button>
                    )}
                  </p>
                  {(r.otherBrands ?? []).length > 0 && (
                    <p className="text-xs text-amber-800">photo also shows: {(r.otherBrands ?? []).join(', ')}</p>
                  )}
                  {r.readBrand && data.order.defaultMerchant
                    && canonicalGiftBrand(r.readBrand).toLowerCase() !== canonicalGiftBrand(data.order.defaultMerchant).toLowerCase() && (
                    <p className="text-xs text-amber-800">order says {data.order.defaultMerchant}</p>
                  )}
                </div>
                {r.region && (
                  <ZoomInset src={previewUrl(r.attachmentId)} region={r.region} />
                )}
              </div>
            ))}

            {rows.length > 0 && (
              <div className="flex items-center gap-3 pt-2">
                <button
                  onClick={save}
                  disabled={saving || !selectedCount || incomplete}
                  className="px-4 py-2 rounded bg-green-600 text-white disabled:opacity-50"
                >
                  {saving ? 'Saving…' : `Save ${selectedCount} code${selectedCount === 1 ? '' : 's'} to order`}
                </button>
                {incomplete && (
                  <span className="text-sm text-amber-800">
                    Every selected code needs a card number, a merchant and a value.
                  </span>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
