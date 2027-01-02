'use client';

import CcAutoSubmitLink from '@/components/CcAutoSubmitLink';
import { useEffect, useRef, useState } from 'react';
import CommitNumberInput from '@/components/CommitNumberInput';
import { cardCountFit, type CcReservationDetails } from '@/lib/ccReservationDetails';

type GiftCard = {
  id: number;
  merchant: string;
  value: number;
  cardNumber: string;
  pin: string | null;
  ccSubmittedAt: string | null;
  ccImagesSentAt?: string | null;
  ccGiftCardId: string | null;
  ccListingId: string | null;
  ccReservationId: number | null;
  ccSubmissionId: string | null;
  ccPurchasePrice: number | null;
  ccPaymentStatus: string | null;
  ccPaymentName: string | null;
};

type CcRate = {
  id: number;
  brandName: string;
  value: number;
  rate: number;
  paymentTerms: number;
  maximumPaymentTerms: number;
  flexType: string;
  availableCap: number;
};

type CcOpenReservation = {
  id: number;
  brandName: string;
  value: number;
  quantity: number;
  submissionDeadline: string;
  details?: CcReservationDetails;
};

function fmt(n: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

function fmtDate(s: string) {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// One table per BRAND — all denominations for a merchant live together,
// sorted high → low. (Was merchant+value, which split a single brand into
// one table per denomination.)
function brandKey(c: GiftCard) {
  return c.merchant.toLowerCase();
}

// Shared column widths for every brand table. Rendered as a <colgroup> under
// `table-fixed` so the Value / Paid / Card Number / PIN / CC / CC ID columns
// line up vertically across brands instead of each table auto-sizing to its
// own content.
const COL_WIDTHS = ['22%', '10%', '10%', '20%', '12%', '6%', '16%', '4%'];

type DraftRow = { merchant: string; value: string; cardNumber: string; pin: string };

export function copyToRemaining(
  rows: DraftRow[],
  idx: number,
  field: 'merchant' | 'value',
): DraftRow[] {
  const source = rows[idx][field];
  if (!source || !source.trim()) return rows;
  return rows.map((r, i) => {
    if (i <= idx) return r;
    const target = r[field];
    if (!target || !target.trim()) {
      return { ...r, [field]: source };
    }
    return r;
  });
}

function GiftCardColGroup() {
  return <colgroup>{COL_WIDTHS.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>;
}

function ReservationPanel({ cards, orderId, onReserved }: {
  cards: GiftCard[];
  orderId: number;
  onReserved: (updatedCards: GiftCard[]) => void;
}) {
  const merchant = cards[0].merchant;
  const value = cards[0].value;
  const [rates, setRates] = useState<CcRate[] | null>(null);
  const [openReservations, setOpenReservations] = useState<CcOpenReservation[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [ratesError, setRatesError] = useState('');
  const [selectedRateId, setSelectedRateId] = useState<number | null>(null);
  const [quantity, setQuantity] = useState(cards.length);
  const [expandedRes, setExpandedRes] = useState<Set<number>>(new Set());
  const [reserving, setReserving] = useState(false);
  const [reserveError, setReserveError] = useState('');
  const [fulfilling, setFulfilling] = useState<number | null>(null);
  const [fulfillError, setFulfillError] = useState('');
  const [cancelling, setCancelling] = useState<number | null>(null);
  // Rate picker is the "fall-back" path when no open reservations match —
  // collapsed by default so panels for multiple brands don't stack into a
  // long scroll. Auto-expands when there are no open reservations to
  // submit against (since rate-picker is the only path forward).
  const [showRates, setShowRates] = useState(false);

  useEffect(() => {
    setLoading(true);
    Promise.all([
      fetch(`/api/cardcenter/rates?brand=${encodeURIComponent(merchant)}&value=${value}`).then(r => r.json()),
      fetch(`/api/cardcenter/reservations?brand=${encodeURIComponent(merchant)}&value=${value}`).then(r => r.json()),
    ])
      .then(([ratesData, resData]: [{ rates?: CcRate[]; error?: string }, { reservations?: CcOpenReservation[]; error?: string }]) => {
        if (ratesData.error) setRatesError(ratesData.error);
        else {
          setRates(ratesData.rates ?? []);
          if (ratesData.rates?.length === 1) setSelectedRateId(ratesData.rates[0].id);
        }
        const openRes = resData.reservations ?? [];
        setOpenReservations(openRes);
        // Auto-expand the rate picker when there's no fast path (no open
        // reservation to submit against) — keeps the user one click away
        // from the only viable action.
        if (openRes.length === 0) setShowRates(true);
      })
      .catch(() => setRatesError('Failed to load rates'))
      .finally(() => setLoading(false));
  }, [merchant, value]);

  async function cancelReservation(reservationId: number) {
    if (!confirm(`Cancel reservation #${reservationId}? This cannot be undone.`)) return;
    setCancelling(reservationId);
    try {
      const res = await fetch(`/api/cardcenter/reservations/${reservationId}`, { method: 'DELETE' });
      if (!res.ok) { setFulfillError(`Couldn't cancel reservation #${reservationId} (HTTP ${res.status}). It is still open.`); return; }
      setOpenReservations(prev => prev?.filter(r => r.id !== reservationId) ?? null);
    } catch { setFulfillError(`Couldn't cancel reservation #${reservationId}: network error. It may still be open.`); } finally {
      setCancelling(null);
    }
  }

  async function fulfillReservation(reservationId: number) {
    setFulfilling(reservationId);
    setFulfillError('');
    try {
      const res = await fetch('/api/cardcenter/fulfill-reservation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reservationId, cardIds: cards.map(c => c.id) }),
      });
      const d = await res.json() as { submitted?: number; error?: string };
      if (!res.ok || d.error) { setFulfillError(d.error ?? 'Failed'); return; }
      const updated = await fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json()) as GiftCard[];
      onReserved(updated);
    } catch (e) {
      setFulfillError(String(e));
    } finally {
      setFulfilling(null);
    }
  }

  async function createReservation() {
    if (!selectedRateId) return;
    setReserving(true);
    setReserveError('');
    try {
      const res = await fetch('/api/cardcenter/reserve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ buyOrderId: selectedRateId, quantity, cardIds: cards.map(c => c.id) }),
      });
      const d = await res.json() as { reservationId?: number; submissionDeadline?: string; submitted?: number; submitError?: string; error?: string };
      if (!res.ok || d.error) { setReserveError(d.error ?? 'Reservation failed'); return; }
      if (d.submitError) setReserveError(`Reserved but submit failed: ${d.submitError}`);
      const updated = await fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json()) as GiftCard[];
      onReserved(updated);
    } catch (e) {
      setReserveError(String(e));
    } finally {
      setReserving(false);
    }
  }

  const selectedRate = rates?.find(r => r.id === selectedRateId);

  return (
    <div className="mt-2 bg-gray-900 border border-gray-700 rounded p-3 space-y-3">
      <p className="text-xs font-medium text-gray-300">
        Submit {cards.length} × {merchant} {fmt(value)}
      </p>

      {loading && <p className="text-xs text-gray-500">Loading…</p>}
      {ratesError && <p className="text-xs text-red-400">{ratesError}</p>}

      {/* Open reservations — fulfill an existing one */}
      {openReservations && openReservations.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs text-gray-500 uppercase tracking-wide">Open reservations</p>
          {openReservations.map(r => {
            const d = r.details;
            const fit = cardCountFit(r.quantity, cards.length);
            const open = expandedRes.has(r.id);
            const pct = d?.rate != null ? `${(d.rate * 100).toFixed(1)}%` : null;
            return (
            <div key={r.id} className="bg-green-950/30 border border-green-900/50 rounded px-2 py-1.5 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setExpandedRes(prev => { const n = new Set(prev); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })}
                  aria-expanded={open}
                  title="Show reservation details"
                  className="text-xs text-green-400 text-left hover:text-green-300"
                >
                  {open ? '▾' : '▸'} #{r.id} · {r.quantity} cards · Due {fmtDate(r.submissionDeadline)}
                  {pct && d?.payoutTotal != null ? ` · ${pct} · ${fmt(d.payoutTotal)}` : ''}
                </button>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    onClick={() => fulfillReservation(r.id)}
                    disabled={fulfilling === r.id || cancelling === r.id}
                    className="text-xs bg-green-700 hover:bg-green-600 disabled:opacity-50 text-white px-2 py-1 rounded transition-colors"
                  >
                    {fulfilling === r.id ? 'Submitting…' : 'Submit to this'}
                  </button>
                  <button
                    onClick={() => cancelReservation(r.id)}
                    disabled={cancelling === r.id || fulfilling === r.id}
                    className="text-xs text-red-500 hover:text-red-400 disabled:opacity-50 transition-colors"
                  >
                    {cancelling === r.id ? '…' : 'Cancel'}
                  </button>
                </div>
              </div>
              {fit !== 'exact' && (
                <p className="text-xs text-yellow-500">
                  Wants {r.quantity} card{r.quantity !== 1 ? 's' : ''}; you are submitting {cards.length}
                  {fit === 'short' ? ' (fewer than wanted)' : ' (more than wanted)'}
                </p>
              )}
              {open && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-gray-300 pt-1">
                  <dt className="text-gray-500">Brand</dt><dd>{r.brandName} · {fmt(r.value)} each</dd>
                  <dt className="text-gray-500">Cards wanted</dt><dd>{r.quantity} (submitting {cards.length})</dd>
                  {pct && <><dt className="text-gray-500">Rate</dt><dd>{pct}{d?.flexType ? ` · ${d.flexType}` : ''}</dd></>}
                  {d?.payoutPerCard != null && <><dt className="text-gray-500">Payout</dt><dd>{fmt(d.payoutPerCard)} per card{d.payoutTotal != null ? ` · ${fmt(d.payoutTotal)} total` : ''}</dd></>}
                  <dt className="text-gray-500">Submit by</dt><dd>{fmtDate(r.submissionDeadline)}{d?.submissionTerms != null ? ` (${d.submissionTerms}d window)` : ''}</dd>
                  {d?.paymentTerms != null && <><dt className="text-gray-500">Paid</dt><dd>{d.paymentTerms} days after submit</dd></>}
                  {d?.buyerName && <><dt className="text-gray-500">Buyer</dt><dd>{d.buyerName}</dd></>}
                  {d?.status && <><dt className="text-gray-500">Status</dt><dd>{d.status}</dd></>}
                  {d?.reservedOn && <><dt className="text-gray-500">Reserved</dt><dd>{fmtDate(d.reservedOn)}</dd></>}
                </dl>
              )}
            </div>
            );
          })}
          {fulfillError && <p className="text-xs text-red-400">{fulfillError}</p>}
          {rates && rates.length > 0 && !showRates && (
            <button
              type="button"
              onClick={() => setShowRates(true)}
              className="text-xs text-gray-500 hover:text-gray-300 pt-1 transition-colors"
            >
              ▾ or reserve &amp; submit at a different rate
            </button>
          )}
        </div>
      )}

      <CcAutoSubmitLink orderId={orderId} merchant={merchant} value={value} cardIds={cards.map(c => c.id)} />

      {/* Reserve + submit flow */}
      {rates && rates.length === 0 && !openReservations?.length && (
        <p className="text-xs text-yellow-500">No open buy orders or reservations found for {merchant} {fmt(value)}</p>
      )}

      {rates && rates.length > 0 && showRates && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {rates.map(r => (
              <button
                key={r.id}
                onClick={() => setSelectedRateId(r.id)}
                className={`text-xs px-3 py-1.5 rounded border transition-colors ${
                  selectedRateId === r.id
                    ? 'bg-blue-700 border-blue-600 text-white'
                    : 'bg-gray-800 border-gray-700 text-gray-300 hover:border-gray-500'
                }`}
              >
                {(r.rate * 100).toFixed(1)}% · {r.paymentTerms}d
                {r.flexType !== 'None' && <span className="text-gray-400"> (flex to {r.maximumPaymentTerms}d)</span>}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-3">
            <label className="text-xs text-gray-400">Quantity</label>
            <CommitNumberInput
              integer
              min={1}
              value={quantity}
              onCommit={v => setQuantity(v ?? 1)}
              className="w-16 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-xs text-white focus:outline-none focus:border-blue-500"
            />
            {selectedRate && (
              <span className="text-xs text-gray-500">Cap: {fmt(selectedRate.availableCap)}</span>
            )}
          </div>

          {reserveError && <p className="text-xs text-red-400">{reserveError}</p>}

          <button
            onClick={createReservation}
            disabled={!selectedRateId || reserving}
            className="text-xs bg-green-700 hover:bg-green-600 disabled:opacity-40 text-white px-4 py-1.5 rounded transition-colors"
          >
            {reserving ? 'Reserving & submitting…' : 'Reserve & Submit'}
          </button>
        </div>
      )}
    </div>
  );
}

export default function GiftCards({ orderId }: { orderId: number }) {
  const [cards, setCards] = useState<GiftCard[]>([]);
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [adding, setAdding] = useState(false);
  const emptyRow = (): DraftRow => ({ merchant: '', value: '', cardNumber: '', pin: '' });
  const [rows, setRows] = useState<DraftRow[]>([emptyRow()]);
  const [addError, setAddError] = useState('');
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitMsg, setSubmitMsg] = useState('');
  const [sendingPhotos, setSendingPhotos] = useState(false);
  const [photosMsg, setPhotosMsg] = useState('');
  const [ccBrands, setCcBrands] = useState<string[]>([]);
  const [editingCcId, setEditingCcId] = useState<number | null>(null);
  const [ccIdDraft, setCcIdDraft] = useState('');
  // Inline merchant edit — typo-correction path. Click the merchant cell to
  // rename in place; Enter to commit, Esc to cancel, blur also commits.
  const [editingMerchantId, setEditingMerchantId] = useState<number | null>(null);
  const [merchantDraft, setMerchantDraft] = useState('');
  const ccIdInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editingCcId !== null) ccIdInputRef.current?.focus(); }, [editingCcId]);
  const [fulfillingRes, setFulfillingRes] = useState<number | null>(null);
  const [fulfillResError, setFulfillResError] = useState('');

  useEffect(() => {
    fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json()).then(setCards);
  }, [orderId]);

  useEffect(() => {
    if (!adding || ccBrands.length > 0) return;
    fetch('/api/cardcenter/brands')
      .then(r => r.json())
      .then((d: { brands: string[] }) => setCcBrands(d.brands))
      .catch(() => {});
  }, [adding]);

  async function fulfillLinkedReservation(reservationId: number, cardIds: number[]) {
    setFulfillingRes(reservationId);
    setFulfillResError('');
    try {
      const res = await fetch('/api/cardcenter/fulfill-reservation', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reservationId, cardIds }),
      });
      const d = await res.json() as { submitted?: number; error?: string };
      if (!res.ok || d.error) { setFulfillResError(d.error ?? 'Failed'); return; }
      const updated = await fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json()) as GiftCard[];
      setCards(updated);
    } catch (e) {
      setFulfillResError(String(e));
    } finally {
      setFulfillingRes(null);
    }
  }

  function updateRow(idx: number, patch: Partial<DraftRow>) {
    setRows(prev => prev.map((r, i) => i === idx ? { ...r, ...patch } : r));
    if (addError) setAddError('');
  }
  function addRow() { setRows(prev => [...prev, emptyRow()]); }
  function removeRow(idx: number) {
    setRows(prev => prev.length > 1 ? prev.filter((_, i) => i !== idx) : [emptyRow()]);
  }

  async function addCard() {
    setAddError('');
    // Filter to non-empty rows, validate each
    const draft = rows
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.merchant.trim() || r.value.trim() || r.cardNumber.trim());
    if (draft.length === 0) return;
    for (const { r, i } of draft) {
      if (!r.merchant.trim()) return setAddError(`Row ${i + 1}: merchant required`);
      if (!r.value.trim() || isNaN(parseFloat(r.value))) return setAddError(`Row ${i + 1}: value required`);
      if (!r.cardNumber.trim()) return setAddError(`Row ${i + 1}: card number required`);
    }
    // Also catch duplicate codes within the batch before we ship them
    const seen = new Map<string, number>();
    for (const { r, i } of draft) {
      const key = r.cardNumber.replace(/\s+/g, '').toLowerCase();
      const prev = seen.get(key);
      if (prev != null) return setAddError(`Row ${prev + 1} and row ${i + 1} have the same card code`);
      seen.set(key, i);
    }

    const created: GiftCard[] = [];
    const failedRows: { r: typeof rows[number]; i: number; why: string }[] = [];
    for (const { r, i } of draft) {
      const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          merchant: r.merchant.trim(),
          value: parseFloat(r.value),
          cardNumber: r.cardNumber.trim(),
          pin: r.pin.trim() || null,
        }),
      }).catch(() => null);
      if (res && res.ok) {
        const card = await res.json();
        created.push(card);
      } else {
        failedRows.push({ r, i, why: res ? `HTTP ${res.status}` : 'network error' });
      }
    }
    if (created.length > 0) setCards(prev => [...prev, ...created]);
    if (failedRows.length > 0) {
      // Keep what did not save so the typed codes and PINs are not lost.
      setRows(failedRows.map(f => f.r));
      setAddError(`Couldn't add ${failedRows.map(f => `row ${f.i + 1} (${f.why})`).join(', ')}. They are still in the form.`);
      return;
    }
    setRows([emptyRow()]);
    setAdding(false);
  }

  async function remove(cardId: number) {
    const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId }),
    });
    if (res.ok) setCards(prev => prev.filter(c => c.id !== cardId));
  }

  function toggleReveal(id: number) {
    setRevealed(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }

  async function toggleCcSubmitted(cardId: number, currentValue: string | null) {
    const ccSubmittedAt = currentValue ? null : new Date().toISOString();
    const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, ccSubmittedAt }),
    });
    if (res.ok) {
      const updated = await res.json();
      setCards(prev => prev.map(c => c.id === cardId ? { ...c, ccSubmittedAt: updated.ccSubmittedAt } : c));
    }
  }

  async function saveMerchant(cardId: number) {
    const next = merchantDraft.trim();
    setEditingMerchantId(null);
    const current = cards.find(c => c.id === cardId)?.merchant ?? '';
    if (!next || next === current) { setMerchantDraft(''); return; }
    const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, merchant: next }),
    });
    if (res.ok) {
      const updated = await res.json() as GiftCard;
      setCards(prev => prev.map(c => c.id === cardId ? { ...c, merchant: updated.merchant } : c));
    }
    setMerchantDraft('');
  }

  async function saveCcGiftCardId(cardId: number) {
    const next = ccIdDraft.trim();
    // Emptying the field is a clear, not a no-op — and clearing the card id
    // has to take the listing id (and the payment data hanging off it) with
    // it. Otherwise the cell keeps rendering ccListingId and the row keeps
    // showing a "Paid" amount, which is exactly the "the × doesn't remove it"
    // symptom.
    if (!next) return clearCcIds(cardId);
    const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, ccGiftCardId: next }),
    });
    if (res.ok) {
      const updated = await res.json() as GiftCard;
      setCards(prev => prev.map(c => c.id === cardId ? { ...c, ccGiftCardId: updated.ccGiftCardId } : c));
    }
    setEditingCcId(null);
  }

  // Wipe every CardCenter identity/payment field on a card. Used when an ID
  // was assigned to a card that was never actually uploaded to CC.
  async function clearCcIds(cardId: number) {
    const cleared = {
      ccGiftCardId: null, ccListingId: null, ccSubmissionId: null,
      ccPurchasePrice: null, ccPaymentStatus: null, ccPaymentName: null, ccPaymentDueAt: null,
    } as const;
    const res = await fetch(`/api/orders/${orderId}/gift-cards`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, ...cleared }),
    });
    if (res.ok) setCards(prev => prev.map(c => c.id === cardId ? { ...c, ...cleared } : c));
    setEditingCcId(null);
    setCcIdDraft('');
  }

  async function clearReservation(groupCards: GiftCard[]) {
    if (!confirm('Clear the stale reservation link? You can create a new reservation after.')) return;
    const results = await Promise.all(groupCards.map(c =>
      fetch(`/api/orders/${orderId}/gift-cards`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cardId: c.id, ccReservationId: null, ccSubmissionId: null }),
      }).then(r => ({ id: c.id, ok: r.ok })).catch(() => ({ id: c.id, ok: false }))
    ));
    const cleared = new Set(results.filter(r => r.ok).map(r => r.id));
    if (cleared.size < groupCards.length) setFulfillResError(`Couldn't clear the reservation link on ${groupCards.length - cleared.size} card(s).`);
    setCards(prev => prev.map(c => cleared.has(c.id) ? { ...c, ccReservationId: null, ccSubmissionId: null } : c));
  }

  async function submitToCardCenter() {
    setSubmitting(true);
    setSubmitMsg('');
    try {
      const res = await fetch('/api/cardcenter/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
      });
      const d = await res.json() as { submitted?: number; duplicate?: number; failed?: number; alreadyDone?: boolean; error?: string; rawError?: string };
      if (!res.ok || d.error) {
        setSubmitMsg(d.error ?? 'Submission failed');
      } else if (d.alreadyDone) {
        setSubmitMsg('All cards already submitted');
      } else {
        const parts = [];
        if (d.submitted) parts.push(`${d.submitted} submitted`);
        if (d.duplicate) parts.push(`${d.duplicate} already on file`);
        if (d.failed) parts.push(`${d.failed} failed${d.rawError ? `: ${d.rawError}` : ''}`);
        setSubmitMsg(parts.join(', '));
        const updated = await fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json());
        setCards(updated);
      }
    } catch (e) {
      setSubmitMsg(String(e));
    } finally {
      setSubmitting(false);
    }
  }

  async function sendPhotosToCardCenter(force = false) {
    setSendingPhotos(true);
    setPhotosMsg('');
    try {
      const res = await fetch('/api/cardcenter/images', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId, force }),
      });
      const d = await res.json() as { sent?: number[]; skippedNoPhoto?: number[]; alreadySent?: number[]; failed?: number[]; photosUploaded?: number; receiptsSent?: number; receiptsSkipped?: { reason: string }[]; error?: string };
      if (!res.ok) {
        setPhotosMsg(d.error ?? 'Sending photos failed');
      } else {
        const parts = [];
        if (d.sent?.length) parts.push(`${d.photosUploaded ?? 0} photos sent for ${d.sent.length} cards`);
        if (d.receiptsSent) parts.push(`${d.receiptsSent} receipt(s) sent`);
        if (d.receiptsSkipped?.length) parts.push(`${d.receiptsSkipped.length} receipt(s) not sent (${d.receiptsSkipped[0].reason})`);
        if (d.alreadySent?.length) parts.push(`${d.alreadySent.length} already sent`);
        if (d.skippedNoPhoto?.length) parts.push(`${d.skippedNoPhoto.length} without a photo`);
        if (d.failed?.length) parts.push(`${d.failed.length} failed${d.error ? `: ${d.error}` : ''}`);
        setPhotosMsg(parts.join(', ') || 'Nothing to send');
        const updated = await fetch(`/api/orders/${orderId}/gift-cards`).then(r => r.json());
        setCards(updated);
      }
    } catch (e) {
      setPhotosMsg(String(e));
    } finally {
      setSendingPhotos(false);
    }
  }

  function copyForCardCenter() {
    const text = cards.map(c => [c.merchant, c.value.toFixed(2), c.cardNumber, c.pin ?? ''].join(',')).join('\n');
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function fallbackCopy(text: string) {
    const el = document.createElement('textarea');
    el.value = text;
    el.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.appendChild(el);
    el.focus();
    el.select();
    document.execCommand('copy');
    document.body.removeChild(el);
  }

  // Group cards by brand; within a brand, sort denominations high → low
  // (stable by card id inside a denomination so rows don't shuffle on edit).
  const groups = new Map<string, GiftCard[]>();
  for (const card of cards) {
    const key = brandKey(card);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(card);
  }
  for (const list of groups.values()) list.sort((a, b) => b.value - a.value || a.id - b.id);

  const allSubmitted = cards.length > 0 && cards.every(c => c.ccSubmittedAt);
  const someUnsubmitted = cards.some(c => !c.ccSubmittedAt);

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-gray-300">Gift Cards</h3>
        <div className="flex items-center gap-2">
          {/* Add button lives next to Copy / Submit so it's always visible
              regardless of how many cards already exist. Hidden when the
              user is actively filling out the add-card form below. */}
          {!adding && (
            <button onClick={() => setAdding(true)} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-2 py-1 rounded transition-colors">
              + Add
            </button>
          )}
          {cards.length > 0 && (
            <>
              <button onClick={copyForCardCenter} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-2 py-1 rounded transition-colors">
                {copied ? '✓ Copied' : 'Copy'}
              </button>
              {cards.some(c => c.ccSubmittedAt && c.ccReservationId != null) && (
                <button
                  onClick={() => sendPhotosToCardCenter(cards.filter(c => c.ccSubmittedAt && c.ccReservationId != null).every(c => c.ccImagesSentAt))}
                  disabled={sendingPhotos}
                  title="Send the photos and receipts linked to each submitted card to CardCenter as a comment on its reservation."
                  className="text-xs bg-gray-800 hover:bg-gray-700 disabled:opacity-40 border border-gray-700 text-gray-400 px-2 py-1 rounded transition-colors">
                  {sendingPhotos ? 'Sending photos…' : 'Send photos to CardCenter'}
                </button>
              )}
              <button onClick={submitToCardCenter} disabled={submitting || allSubmitted}
                className="text-xs bg-blue-700 hover:bg-blue-600 disabled:opacity-40 text-white px-2 py-1 rounded transition-colors">
                {submitting ? 'Submitting…' : allSubmitted ? '✓ Submitted' : someUnsubmitted ? 'Submit to CardCenter' : 'Submit to CardCenter'}
              </button>
            </>
          )}
        </div>
      </div>

      {photosMsg && (
        <p className={`text-xs px-2 py-1 rounded ${/failed|Failed|error|not configured/.test(photosMsg) ? 'bg-red-900/40 text-red-300' : 'bg-green-900/40 text-green-300'}`}>
          {photosMsg}
        </p>
      )}

      {submitMsg && (
        <p className={`text-xs px-2 py-1 rounded ${submitMsg.includes('failed') || submitMsg.includes('Failed') ? 'bg-red-900/40 text-red-300' : 'bg-green-900/40 text-green-300'}`}>
          {submitMsg}
        </p>
      )}

      {cards.length > 0 && (
        <div className="space-y-4">
          {Array.from(groups.entries()).map(([key, groupCards]) => {
            const unsubmitted = groupCards.filter(c => !c.ccSubmittedAt);
            // Split unsubmitted by reservation ID so each reservation gets its own status row
            const reservationGroups = new Map<number, GiftCard[]>();
            const unreserved: GiftCard[] = [];
            for (const c of unsubmitted) {
              if (c.ccReservationId != null) {
                if (!reservationGroups.has(c.ccReservationId)) reservationGroups.set(c.ccReservationId, []);
                reservationGroups.get(c.ccReservationId)!.push(c);
              } else {
                unreserved.push(c);
              }
            }
            return (
              <div key={key}>
                {/* One status row per reservation ID */}
                {Array.from(reservationGroups.entries()).map(([resId, resCards]) => (
                  <div key={resId} className="flex items-center gap-2 mb-1">
                    <span className="text-xs text-green-400">
                      Reserved #{resId} · {fmt(resCards[0].value)} ({resCards.length} card{resCards.length !== 1 ? 's' : ''})
                      {resCards[0].ccSubmissionId && (
                        <span className="text-gray-500 ml-1">· {resCards[0].ccSubmissionId.slice(0, 8)}…</span>
                      )}
                    </span>
                    <button
                      onClick={() => fulfillLinkedReservation(resId, resCards.map(c => c.id))}
                      disabled={fulfillingRes === resId}
                      className="text-xs bg-green-800 hover:bg-green-700 disabled:opacity-40 text-white px-2 py-0.5 rounded transition-colors"
                    >
                      {fulfillingRes === resId ? 'Submitting…' : 'Submit'}
                    </button>
                    <button
                      onClick={() => clearReservation(resCards)}
                      className="text-xs text-gray-600 hover:text-red-400 transition-colors"
                      title="Clear stale reservation link"
                    >
                      × Clear
                    </button>
                  </div>
                ))}
                {fulfillResError && <p className="text-xs text-red-400 mb-1">{fulfillResError}</p>}
                {unreserved.length > 0 && reservationGroups.size === 0 && (
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs text-yellow-600">No reservation ({unreserved.length} card{unreserved.length !== 1 ? 's' : ''} pending)</span>
                  </div>
                )}

                <div className="rounded border border-gray-800 overflow-x-auto">
                  <table className="w-full table-fixed text-xs min-w-[44rem]">
                    <GiftCardColGroup />
                    <thead className="bg-gray-900 text-gray-500 uppercase">
                      <tr>
                        <th className="px-3 py-2 text-left">Merchant</th>
                        <th className="px-3 py-2 text-right">Value</th>
                        <th className="px-3 py-2 text-right">Paid</th>
                        <th className="px-3 py-2 text-left">Card Number</th>
                        <th className="px-3 py-2 text-left">PIN</th>
                        <th className="px-3 py-2 text-center">CC</th>
                        <th className="px-3 py-2 text-left">CC ID</th>
                        <th className="px-3 py-2 w-8"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-800">
                      {groupCards.map(c => {
                        const show = revealed.has(c.id);
                        return (
                          <tr key={c.id} className="hover:bg-gray-900/40">
                            <td className="px-3 py-2 text-gray-300">
                              {editingMerchantId === c.id ? (
                                <input
                                  autoFocus
                                  value={merchantDraft}
                                  onChange={e => setMerchantDraft(e.target.value)}
                                  onKeyDown={e => {
                                    if (e.key === 'Enter') saveMerchant(c.id);
                                    else if (e.key === 'Escape') { setEditingMerchantId(null); setMerchantDraft(''); }
                                  }}
                                  onBlur={() => saveMerchant(c.id)}
                                  className="bg-gray-800 border border-blue-600 rounded px-2 py-0.5 text-xs text-white w-32 focus:outline-none"
                                />
                              ) : (
                                <button
                                  onClick={() => { setEditingMerchantId(c.id); setMerchantDraft(c.merchant); }}
                                  title="Click to rename (fixes typos that block CC matching)"
                                  className="hover:text-white transition-colors text-left"
                                >
                                  {c.merchant}
                                </button>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right text-green-400">{fmt(c.value)}</td>
                            <td className={`px-3 py-2 text-right ${
                              c.ccPurchasePrice == null ? 'text-gray-600'
                                : c.ccPaymentStatus === 'Waiting' ? 'text-amber-300'
                                : 'text-emerald-300'
                            }`} title={
                              c.ccPurchasePrice == null ? 'Not yet paid by CardCenter'
                                : c.ccPaymentStatus === 'Waiting' ? `Scheduled ${fmt(c.ccPurchasePrice)}${c.ccPaymentName ? ` (${c.ccPaymentName})` : ''} — not yet paid`
                                : `CardCenter paid ${fmt(c.ccPurchasePrice)}${c.ccPaymentName ? ` (${c.ccPaymentName})` : ''}`
                            }>
                              {c.ccPurchasePrice != null ? fmt(c.ccPurchasePrice) : <span className="text-gray-600">—</span>}
                              {c.ccPurchasePrice != null && c.ccPaymentStatus === 'Waiting' && (
                                <span className="ml-1 text-[10px] uppercase tracking-wide">Scheduled</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-gray-300 max-w-[8rem]">
                              <button onClick={() => toggleReveal(c.id)} className="hover:text-white transition-colors block max-w-full truncate text-left">
                                {show ? c.cardNumber : '••••••••••••'}
                              </button>
                            </td>
                            <td className="px-3 py-2 font-mono text-gray-400">
                              {c.pin ? (show ? c.pin : '••••') : '—'}
                            </td>
                            <td className="px-3 py-2 text-center">
                              <button
                                onClick={() => toggleCcSubmitted(c.id, c.ccSubmittedAt)}
                                title={c.ccSubmittedAt ? `Submitted ${new Date(c.ccSubmittedAt).toLocaleDateString()} — click to unmark` : 'Not submitted — click to mark as sent'}
                                className="hover:opacity-70 transition-opacity"
                              >
                                {c.ccSubmittedAt ? <span className="text-green-400">✓</span> : <span className="text-gray-600">—</span>}
                              </button>
                              {c.ccImagesSentAt && (
                                <span className="ml-1 text-[10px] text-blue-400" title={`Photos sent to CardCenter ${new Date(c.ccImagesSentAt).toLocaleString()}`}>📷 sent</span>
                              )}
                            </td>
                            <td className="px-3 py-2 font-mono text-xs text-gray-400">
                              {editingCcId === c.id ? (
                                <span className="flex items-center gap-1">
                                  <input
                                    ref={ccIdInputRef}
                                    value={ccIdDraft}
                                    onChange={e => setCcIdDraft(e.target.value)}
                                    onKeyDown={e => { if (e.key === 'Enter') saveCcGiftCardId(c.id); if (e.key === 'Escape') setEditingCcId(null); }}
                                    className="w-24 bg-gray-800 border border-gray-600 rounded px-1 py-0.5 text-white focus:outline-none focus:border-blue-500"
                                  />
                                  <button onClick={() => saveCcGiftCardId(c.id)} title="Save" className="text-green-400 hover:text-green-300">✓</button>
                                  <button
                                    onClick={() => clearCcIds(c.id)}
                                    title="Remove the stored CardCenter IDs and payment data from this card (Esc to cancel without changing anything)"
                                    className="text-gray-500 hover:text-red-400"
                                  >✕</button>
                                </span>
                              ) : (
                                <button
                                  onClick={() => { setEditingCcId(c.id); setCcIdDraft(c.ccGiftCardId ?? ''); }}
                                  className="hover:text-white transition-colors text-left"
                                  title={`CC listing id: ${c.ccListingId ?? '—'} / gift card id: ${c.ccGiftCardId ?? '—'}\nClick to edit gift card id`}
                                >
                                  {c.ccListingId
                                    ? <>{c.ccListingId}{c.ccGiftCardId && <span className="text-gray-600 text-[10px] ml-1">·{c.ccGiftCardId}</span>}</>
                                    : (c.ccGiftCardId ?? <span className="text-gray-700">—</span>)}
                                </button>
                              )}
                            </td>
                            <td className="px-3 py-2 text-right">
                              <button onClick={() => remove(c.id)} className="text-gray-600 hover:text-red-400 transition-colors">×</button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* A CardCenter reservation is always for one brand at ONE
                    face value, so the submit panel still has to be split per
                    denomination even though the table above is per brand. */}
                {Array.from(
                  unreserved.reduce((m, c) => {
                    if (!m.has(c.value)) m.set(c.value, []);
                    m.get(c.value)!.push(c);
                    return m;
                  }, new Map<number, GiftCard[]>()).entries(),
                )
                  .sort((a, b) => b[0] - a[0])
                  .map(([value, valueCards]) => (
                    <ReservationPanel
                      key={value}
                      cards={valueCards}
                      orderId={orderId}
                      onReserved={setCards}
                    />
                  ))}
              </div>
            );
          })}
        </div>
      )}

      {adding ? (
        <div className="bg-gray-900 border border-gray-700 rounded p-3 space-y-2">
          {ccBrands.length > 0 && (
            <datalist id="cc-brands">
              {ccBrands.map(b => <option key={b} value={b} />)}
            </datalist>
          )}
          <div className="hidden sm:grid grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_minmax(0,1fr)_auto] gap-2 text-[10px] uppercase tracking-wide text-gray-500 px-1">
            <div>Merchant</div>
            <div>Value</div>
            <div>Card Number</div>
            <div>PIN</div>
            <div className="w-6" />
          </div>
          {rows.map((r, idx) => (
            <div key={idx} className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_minmax(0,1fr)_auto] gap-2 items-center">
              <div className="flex gap-1 items-center min-w-0">
                <input
                  placeholder="Merchant"
                  list="cc-brands"
                  value={r.merchant}
                  onChange={e => updateRow(idx, { merchant: e.target.value })}
                  className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs text-white focus:outline-none focus:border-blue-500 min-w-0"
                />
                <button
                  type="button"
                  onClick={() => setRows(copyToRemaining(rows, idx, 'merchant'))}
                  disabled={!r.merchant.trim()}
                  title="Copy to remaining"
                  className="shrink-0 text-gray-500 hover:text-blue-400 transition-colors"
                >⤵</button>
              </div>
              <div className="flex gap-1 items-center min-w-0">
                <input
                  placeholder="50.00"
                  type="number"
                  step="0.01"
                  value={r.value}
                  onChange={e => updateRow(idx, { value: e.target.value })}
                  className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs text-white focus:outline-none focus:border-blue-500 min-w-0"
                />
                <button
                  type="button"
                  onClick={() => setRows(copyToRemaining(rows, idx, 'value'))}
                  disabled={!r.value.trim()}
                  title="Copy to remaining"
                  className="shrink-0 text-gray-500 hover:text-blue-400 transition-colors"
                >⤵</button>
              </div>
              <textarea
                // Firefox's credit-card autofill heuristic silently replaces
                // the whole value on each digit keystroke for shape-matching
                // <input> fields — verified via keystroke diag 2026-07-05.
                // None of autoComplete=new-password, non-card name, readOnly,
                // inputMode=text, data-lpignore stop it. Firefox card autofill
                // categorically does not target <textarea>, so we render one
                // row styled as a single-line input.
                placeholder="Card Number"
                value={r.cardNumber}
                onChange={e => updateRow(idx, { cardNumber: e.target.value.replace(/\r?\n/g, '') })}
                onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}
                rows={1}
                autoComplete="off"
                name={`giftCardCode_${idx}`}
                spellCheck={false}
                className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-blue-500 min-w-0 resize-none leading-tight"
              />
              <input
                placeholder="PIN"
                value={r.pin}
                onChange={e => updateRow(idx, { pin: e.target.value })}
                type="text"
                autoComplete="new-password"
                name={`giftCardPin_${idx}`}
                inputMode="text"
                spellCheck={false}
                readOnly
                onFocus={e => e.currentTarget.removeAttribute('readonly')}
                data-lpignore="true"
                data-1p-ignore="true"
                className="bg-gray-800 border border-gray-700 rounded px-2 py-1.5 text-xs text-white font-mono focus:outline-none focus:border-blue-500 min-w-0"
              />
              <button
                type="button"
                onClick={() => removeRow(idx)}
                title="Remove row"
                className="w-6 h-6 text-gray-500 hover:text-red-400 transition-colors"
              >×</button>
            </div>
          ))}
          <button
            type="button"
            onClick={addRow}
            className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 border-dashed text-gray-400 px-3 py-1.5 rounded transition-colors"
          >+ Add row</button>
          {addError && <p className="text-xs text-red-400">{addError}</p>}
          <div className="flex gap-2 pt-1">
            <button onClick={addCard} className="text-xs bg-blue-600 hover:bg-blue-500 text-white px-3 py-1.5 rounded transition-colors">
              Save {rows.filter(r => r.merchant || r.cardNumber).length > 1 ? `${rows.filter(r => r.merchant || r.cardNumber).length} cards` : 'card'}
            </button>
            <button onClick={() => { setAdding(false); setRows([emptyRow()]); setAddError(''); }}
              className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-3 py-1.5 rounded transition-colors">Cancel</button>
          </div>
        </div>
      ) : cards.length === 0 ? (
        // First-time empty-state CTA when no cards exist yet.
        // (The header "+ Add" button is also visible — this is a nicer
        // visual cue for an empty section.)
        <button onClick={() => setAdding(true)} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-400 px-3 py-1.5 rounded-md transition-colors">
          + Add Gift Card
        </button>
      ) : null}
    </div>
  );
}
