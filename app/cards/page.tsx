'use client';

import { useEffect, useState } from 'react';
import { ORIGINAL_FROM, rateEntryOn, todayKey } from '@/lib/cardRates';

type MerchantRate = { id: number; merchant: string; pointsPerDollar: number };
type Card = {
  id: number;
  name: string;
  last4: string | null;
  milesProgram: string | null;
  rewardsRate: number | null;
  excludeShippingFromCashback: boolean;
  basePointsPerDollar: number | null;
  merchantRates: MerchantRate[];
  rateHistory?: RateHistoryRow[];
  spendYearType: string;
  spendYearResetMMDD: string | null;
  currentSpend: number;
  yearLimit: { amount: number; rateAfter: number } | null;
  overSince: string | null;
  lastFours: { id: number; last4: string }[];
};
type RateHistoryRow = { id: number; effectiveFrom: string; rewardsRate: number | null; basePointsPerDollar: number | null };
type RateType = 'cashback' | 'points';

const fmt = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 0 });

function rateLabel(r: { rewardsRate: number | null; basePointsPerDollar: number | null }) {
  return r.basePointsPerDollar != null ? `${r.basePointsPerDollar}x points` : r.rewardsRate != null ? `${r.rewardsRate}% back` : 'no rate';
}

// "Change rate from date…" plus the card's past rates. An order earns at the
// rate in effect on its order date, so changing the rate here leaves earlier
// orders exactly as they were.
function RateHistoryPanel({ card, rateType, onCurrentRate, onChanged }: {
  card: Card;
  rateType: RateType;
  onCurrentRate: (v: string) => void;
  onChanged: () => void;
}) {
  const [history, setHistory] = useState<RateHistoryRow[]>(card.rateHistory ?? []);
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [value, setValue] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  function applied(next: RateHistoryRow[]) {
    setHistory(next);
    const cur = rateEntryOn(next, todayKey());
    const v = cur ? (rateType === 'points' ? cur.basePointsPerDollar : cur.rewardsRate) : null;
    onCurrentRate(v != null ? String(v) : '');
    onChanged();
  }

  async function add() {
    setErr('');
    const n = parseFloat(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !Number.isFinite(n)) { setErr('Pick a date and enter the new rate.'); return; }
    setBusy(true);
    const res = await fetch(`/api/cards/${card.id}/rates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ effectiveFrom: from, rewardsRate: rateType === 'cashback' ? n : null, basePointsPerDollar: rateType === 'points' ? n : null }),
    });
    setBusy(false);
    const data = await res.json();
    if (!res.ok) { setErr(data.error ?? 'Could not save the rate.'); return; }
    applied(data);
    setOpen(false); setFrom(''); setValue('');
  }

  async function remove(id: number) {
    if (!confirm('Remove this rate change? Orders from that date on go back to the earlier rate.')) return;
    const res = await fetch(`/api/cards/${card.id}/rates?entryId=${id}`, { method: 'DELETE' });
    const data = await res.json();
    if (res.ok) applied(data);
    else setErr(data.error ?? 'Could not remove the rate.');
  }

  const rows = [...history].sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  return (
    <div className="border-t border-gray-800 pt-3 space-y-2">
      <div className="flex items-center gap-3">
        <span className="text-sm text-gray-400">Rate history</span>
        <button type="button" onClick={() => setOpen(!open)} className="text-blue-400 hover:text-blue-300 text-xs transition-colors">Change rate from date…</button>
      </div>
      {open && (
        <div className="flex flex-wrap items-center gap-2">
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="input text-sm" />
          <input type="text" inputMode="decimal" value={value} onChange={e => setValue(e.target.value.replace(/[^0-9.]/g, ''))} className="input w-24 text-sm" placeholder={rateType === 'points' ? 'x pts' : '% back'} />
          <button type="button" onClick={add} disabled={busy} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-3 py-1.5 rounded-md text-sm transition-colors">Apply from this date</button>
        </div>
      )}
      {err && <p className="text-xs text-red-400">{err}</p>}
      {rows.length > 0 && (
        <ul className="text-xs text-gray-400 space-y-1">
          {rows.map(r => (
            <li key={r.id} className="flex items-center gap-3">
              <span className="w-28 text-gray-500">{r.effectiveFrom === ORIGINAL_FROM ? 'Original' : `From ${r.effectiveFrom}`}</span>
              <span>{rateLabel(r)}</span>
              {r.effectiveFrom !== ORIGINAL_FROM && <button type="button" onClick={() => remove(r.id)} className="text-gray-500 hover:text-red-400">Remove</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CardForm({ 
  editing,
  name,
  setName,
  last4,
  setLast4,
  milesProgram,
  setMilesProgram,
  rateType,
  setRateType,
  rateValue,
  setRateValue,
  excludeShipping,
  setExcludeShipping,
  spendYearType,
  setSpendYearType,
  spendYearResetMMDD,
  setSpendYearResetMMDD,
  saving,
  save,
  cancelEdit,
  additionalLastFours,
  onAddLastFour,
  onRemoveLastFour,
  onChanged
}: {
  editing: Card | null;
  name: string;
  setName: (name: string) => void;
  last4: string;
  setLast4: (last4: string) => void;
  milesProgram: string;
  setMilesProgram: (milesProgram: string) => void;
  rateType: RateType;
  setRateType: (rateType: RateType) => void;
  rateValue: string;
  setRateValue: (rateValue: string) => void;
  excludeShipping: boolean;
  setExcludeShipping: (excludeShipping: boolean) => void;
  spendYearType: 'calendar' | 'cardmember';
  setSpendYearType: (spendYearType: 'calendar' | 'cardmember') => void;
  spendYearResetMMDD: string;
  setSpendYearResetMMDD: (spendYearResetMMDD: string) => void;
  saving: boolean;
  save: () => void;
  cancelEdit: () => void;
  additionalLastFours: string[];
  onAddLastFour: (last4: string) => void;
  onRemoveLastFour: (index: number) => void;
  onChanged: () => void;
}) {
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3">
      <h2 className="text-sm font-medium text-gray-300">{editing ? 'Edit Card' : 'Add Card'}</h2>
      <input
        type="text"
        value={name}
        onChange={e => setName(e.target.value)}
        className="input w-full"
        placeholder="Card name (e.g. Chase Sapphire)"
      />
      <input
        type="text"
        inputMode="numeric"
        maxLength={4}
        value={last4}
        onChange={e => setLast4(e.target.value.replace(/\D/g, '').slice(0, 4))}
        autoComplete="off"
        spellCheck={false}
        // name="cc-number" or similar triggers Firefox autofill that overwrites
        // the controlled value mid-typing. Random name keeps autofill off.
        name="last4-no-autofill"
        className="input w-full"
        placeholder="Last 4 digits — enables auto-assign on order import (optional)"
      />
      
      {/* Additional last-4s section */}
      <div className="mt-3">
        <p className="text-xs text-gray-400 mb-1">Other last-4s: authorized-user cards and Apple Pay. Apple Pay pays with its own number, so receipts show a different last 4: find it in Wallet, tap the card, then Card Number (Device Account Number). Add one per phone or watch.</p>
        <div className="flex flex-wrap gap-2 mb-2">
          {additionalLastFours.map((lastFour, index) => (
            <span 
              key={index} 
              className="bg-gray-800 border border-gray-700 rounded-full px-3 py-1 text-sm flex items-center gap-1"
            >
              {lastFour}
              <button
                type="button"
                onClick={() => onRemoveLastFour(index)}
                className="text-gray-500 hover:text-red-400 leading-none"
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <input
            type="text"
            inputMode="numeric"
            maxLength={4}
            placeholder="Add new last-4"
            className="input w-full max-w-xs text-sm"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const value = e.currentTarget.value.replace(/\D/g, '').slice(0, 4);
                if (value && !additionalLastFours.includes(value)) {
                  onAddLastFour(value);
                  e.currentTarget.value = '';
                }
              }
            }}
          />
          <button
            type="button"
            onClick={(e) => {
              const input = e.currentTarget.previousElementSibling as HTMLInputElement;
              const value = input.value.replace(/\D/g, '').slice(0, 4);
              if (value && !additionalLastFours.includes(value)) {
                onAddLastFour(value);
                input.value = '';
              }
            }}
            className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-1.5 rounded-md text-sm transition-colors"
          >
            Add
          </button>
        </div>
      </div>
      <input
        type="text"
        value={milesProgram}
        onChange={e => setMilesProgram(e.target.value)}
        className="input w-full"
        placeholder="Miles/points program (e.g. Chase UR, Amex MR, Marriott Bonvoy, Hilton Honors) — optional"
      />
      <div className="flex gap-2 items-center">
        <div className="flex rounded-md overflow-hidden border border-gray-700 text-sm">
          <button
            type="button"
            onClick={() => setRateType('cashback')}
            className={`px-3 py-1.5 transition-colors ${rateType === 'cashback' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
          >
            Cashback %
          </button>
          <button
            type="button"
            onClick={() => setRateType('points')}
            className={`px-3 py-1.5 transition-colors ${rateType === 'points' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
          >
            Points ×
          </button>
        </div>
        <div className="relative flex-1">
          <input
            type="number"
            step={rateType === 'cashback' ? '0.1' : '0.5'}
            min="0"
            value={rateValue}
            onChange={e => setRateValue(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && save()}
            className="input w-full pr-8"
            placeholder={rateType === 'cashback' ? 'e.g. 2' : 'e.g. 3'}
          />
          <span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
            {rateType === 'cashback' ? '%' : '×'}
          </span>
        </div>
      </div>

      {rateType === 'cashback' && (
        <label className="flex items-center gap-2 text-sm text-gray-400">
          <input
            type="checkbox"
            checked={excludeShipping}
            onChange={e => setExcludeShipping(e.target.checked)}
            className="rounded border-gray-700"
          />
          Excludes shipping (the rate pays on the items only)
        </label>
      )}

      <div className="flex gap-2 items-center">
        <span className="text-sm text-gray-400 whitespace-nowrap">Spend year:</span>
        <div className="flex rounded-md overflow-hidden border border-gray-700 text-sm">
          <button
            type="button"
            onClick={() => setSpendYearType('calendar')}
            className={`px-3 py-1.5 transition-colors ${spendYearType === 'calendar' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
          >
            Calendar
          </button>
          <button
            type="button"
            onClick={() => setSpendYearType('cardmember')}
            className={`px-3 py-1.5 transition-colors ${spendYearType === 'cardmember' ? 'bg-blue-600 text-white' : 'bg-gray-800 text-gray-400 hover:text-white'}`}
          >
            Cardmember
          </button>
        </div>
        {spendYearType === 'cardmember' && (
          <input
            type="text"
            value={spendYearResetMMDD}
            onChange={e => {
              let v = e.target.value.replace(/[^\d/]/g, '');
              if (/^\d{4}$/.test(v)) v = v.slice(0, 2) + '/' + v.slice(2);
              setSpendYearResetMMDD(v);
            }}
            className="input w-24 text-sm"
            placeholder="MM/DD"
            maxLength={5}
          />
        )}
      </div>

      <p className="text-xs text-gray-500">
        {rateType === 'cashback'
          ? 'Cashback % is used to calculate dollar earnings on orders.'
          : 'Base points multiplier applies at all merchants unless overridden below.'}
      </p>
      {editing && <RateHistoryPanel key={editing.id} card={editing} rateType={rateType} onCurrentRate={setRateValue} onChanged={onChanged} />}
      <div className="flex gap-2">
        <button onClick={save} disabled={saving || !name.trim()} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white px-4 py-2 rounded-md text-sm transition-colors">
          {saving ? 'Saving…' : editing ? 'Save Changes' : 'Add Card'}
        </button>
        {editing && (
          <button onClick={cancelEdit} className="bg-gray-800 hover:bg-gray-700 text-gray-300 px-4 py-2 rounded-md text-sm transition-colors">
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

export default function CardsPage() {
  const [cards, setCards] = useState<Card[]>([]);
  const [closed, setClosed] = useState<{ id: number; name: string; last4: string | null }[]>([]);
  const [closeErr, setCloseErr] = useState('');
  const [name, setName] = useState('');
  const [last4, setLast4] = useState('');
  const [milesProgram, setMilesProgram] = useState('');
  const [rateType, setRateType] = useState<RateType>('cashback');
  const [rateValue, setRateValue] = useState('');
  const [excludeShipping, setExcludeShipping] = useState(false);
  const [spendYearType, setSpendYearType] = useState<'calendar' | 'cardmember'>('calendar');
  const [spendYearResetMMDD, setSpendYearResetMMDD] = useState('');
  const [editing, setEditing] = useState<Card | null>(null);
  const [saving, setSaving] = useState(false);

  const [openRates, setOpenRates] = useState<number | null>(null);
  const [newMerchant, setNewMerchant] = useState('');
  const [newPoints, setNewPoints] = useState('');

  // State for additional last-4s
  const [additionalLastFours, setAdditionalLastFours] = useState<string[]>([]);

  function handleAddLastFour(last4: string) {
    if (!additionalLastFours.includes(last4)) {
      setAdditionalLastFours([...additionalLastFours, last4]);
    }
  }

  function handleRemoveLastFour(index: number) {
    const newLastFours = [...additionalLastFours];
    newLastFours.splice(index, 1);
    setAdditionalLastFours(newLastFours);
  }

  function load() {
    fetch('/api/cards').then(r => r.json()).then(setCards);
    fetch('/api/cards?closed=1').then(r => r.json()).then(setClosed);
  }

  useEffect(() => { load(); }, []);

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    const v = rateValue.trim() !== '' ? parseFloat(rateValue) : null;
    const payload = {
      name: name.trim(),
      last4: last4.trim().match(/^\d{4}$/) ? last4.trim() : null,
      milesProgram: milesProgram.trim() || null,
      rewardsRate: rateType === 'cashback' ? v : null,
      excludeShippingFromCashback: rateType === 'cashback' ? excludeShipping : false,
      basePointsPerDollar: rateType === 'points' ? v : null,
      spendYearType,
      spendYearResetMMDD: spendYearType === 'cardmember' ? spendYearResetMMDD.trim() || null : null,
      additionalLastFours
    };
    if (editing) {
      await fetch(`/api/cards/${editing.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      setEditing(null);
    } else {
      await fetch('/api/cards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    }
    setName('');
    setLast4('');
    setMilesProgram('');
    setRateValue('');
    setExcludeShipping(false);
    setSpendYearType('calendar');
    setSpendYearResetMMDD('');
    setAdditionalLastFours([]);
    setSaving(false);
    load();
  }

  async function setCardClosed(id: number, close: boolean) {
    if (close && !confirm('Close this card? It leaves every list. Its orders, and the bank transactions saved for it, stay.')) return;
    const r = await fetch(`/api/cards/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ closed: close }) });
    setCloseErr(r.ok ? '' : (await r.json().catch(() => null))?.error ?? 'That did not work. Try again.');
    if (openRates === id) setOpenRates(null);
    load();
  }

  async function remove(id: number) {
    if (!confirm('Delete this card?')) return;
    await fetch(`/api/cards/${id}`, { method: 'DELETE' });
    if (openRates === id) setOpenRates(null);
    load();
  }

  function startEdit(c: Card) {
    setEditing(c);
    setName(c.name);
    setLast4(c.last4 ?? '');
    setMilesProgram(c.milesProgram ?? '');
    setSpendYearType(c.spendYearType === 'cardmember' ? 'cardmember' : 'calendar');
    setSpendYearResetMMDD(c.spendYearResetMMDD ?? '');
    setExcludeShipping(c.excludeShippingFromCashback);
    if (c.basePointsPerDollar != null) {
      setRateType('points');
      setRateValue(String(c.basePointsPerDollar));
    } else {
      setRateType('cashback');
      setRateValue(c.rewardsRate != null ? String(c.rewardsRate) : '');
    }
    // Seed additional last-4s from the card's existing lastFours
    setAdditionalLastFours(c.lastFours.map(l => l.last4));
  }

  function cancelEdit() {
    setEditing(null);
    setName('');
    setLast4('');
    setMilesProgram('');
    setRateValue('');
    setExcludeShipping(false);
    setRateType('cashback');
    setSpendYearType('calendar');
    setSpendYearResetMMDD('');
    setAdditionalLastFours([]);
  }

  async function addMerchantRate(cardId: number) {
    if (!newMerchant.trim() || !newPoints.trim()) return;
    await fetch('/api/cards/merchant-rates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cardId, merchant: newMerchant.trim(), pointsPerDollar: newPoints }),
    });
    setNewMerchant('');
    setNewPoints('');
    load();
  }

  async function removeMerchantRate(rateId: number) {
    await fetch(`/api/cards/merchant-rates/${rateId}`, { method: 'DELETE' });
    load();
  }

  function cardSummary(c: Card) {
    if (c.rewardsRate != null) return `${c.rewardsRate}% cashback`;
    if (c.basePointsPerDollar != null) return `${c.basePointsPerDollar}x base points`;
    return 'no base rate';
  }

  function spendLabel(c: Card) {
    if (c.spendYearType === 'cardmember' && c.spendYearResetMMDD) {
      return `Cardmember year (resets ${c.spendYearResetMMDD})`;
    }
    return `${new Date().getFullYear()} calendar year`;
  }

  return (
    <div className="space-y-6 max-w-lg">
      <div>
        <h1 className="text-2xl font-bold">Credit Cards</h1>
        <p className="text-gray-400 text-sm mt-1">Manage cards, cashback rates, and per-merchant miles rates</p>
      </div>

      {/* Only show the form at top when not editing */}
      {editing === null && (
        <CardForm
          editing={editing}
          name={name}
          setName={setName}
          last4={last4}
          setLast4={setLast4}
          milesProgram={milesProgram}
          setMilesProgram={setMilesProgram}
          rateType={rateType}
          setRateType={setRateType}
          rateValue={rateValue}
          setRateValue={setRateValue}
          excludeShipping={excludeShipping}
          setExcludeShipping={setExcludeShipping}
          spendYearType={spendYearType}
          setSpendYearType={setSpendYearType}
          spendYearResetMMDD={spendYearResetMMDD}
          setSpendYearResetMMDD={setSpendYearResetMMDD}
          saving={saving}
          save={save}
          cancelEdit={cancelEdit}
          additionalLastFours={additionalLastFours}
          onAddLastFour={handleAddLastFour}
          onRemoveLastFour={handleRemoveLastFour}
                onChanged={load}
        />
      )}

      <div className="space-y-2">
        {cards.length === 0 && <p className="text-gray-500 text-sm">No cards yet.</p>}
        {cards.map(c => (
          <div key={c.id} className="bg-gray-900 border border-gray-800 rounded-lg overflow-hidden">
            {/* Show the edit form inline when editing this specific card */}
            {editing?.id === c.id && (
              <CardForm
                editing={editing}
                name={name}
                setName={setName}
                last4={last4}
                setLast4={setLast4}
                milesProgram={milesProgram}
                setMilesProgram={setMilesProgram}
                rateType={rateType}
                setRateType={setRateType}
                rateValue={rateValue}
                setRateValue={setRateValue}
                excludeShipping={excludeShipping}
                setExcludeShipping={setExcludeShipping}
                spendYearType={spendYearType}
                setSpendYearType={setSpendYearType}
                spendYearResetMMDD={spendYearResetMMDD}
                setSpendYearResetMMDD={setSpendYearResetMMDD}
                saving={saving}
                save={save}
                cancelEdit={cancelEdit}
                additionalLastFours={additionalLastFours}
                onAddLastFour={handleAddLastFour}
                onRemoveLastFour={handleRemoveLastFour}
                onChanged={load}
              />
            )}
            
            <div className="flex items-center justify-between px-4 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium">{c.name}</span>
                  {c.milesProgram && (
                    <span className="text-xs bg-purple-900/40 text-purple-300 border border-purple-800/50 rounded-full px-2 py-0.5">{c.milesProgram}</span>
                  )}
                  <span className={`text-sm ${c.rewardsRate != null || c.basePointsPerDollar != null ? 'text-gray-400' : 'text-gray-600'}`}>
                    {cardSummary(c)}
                  </span>
                </div>
                <div className="text-xs text-gray-500 mt-0.5">
                  <span className="text-gray-400 font-medium">{fmt(c.currentSpend)}</span>
                  <span className="ml-1">{c.yearLimit ? `of ${fmt(c.yearLimit.amount)} ` : ''}spent · {spendLabel(c)}</span>
                </div>
                {c.yearLimit && c.overSince && (
                  <div role="alert" className="text-xs text-red-400 mt-0.5">
                    Over this year’s limit since {c.overSince}. New charges earn {c.yearLimit.rateAfter}{c.rewardsRate != null ? '%' : 'x'} until it resets.
                  </div>
                )}
              </div>
              <div className="flex gap-3 items-center ml-3 shrink-0">
                {c.basePointsPerDollar != null && (
                  <button
                    onClick={() => setOpenRates(openRates === c.id ? null : c.id)}
                    className="text-gray-400 hover:text-white text-xs transition-colors"
                  >
                    Merchant rates {c.merchantRates.length > 0 ? `(${c.merchantRates.length})` : ''}
                  </button>
                )}
                <button onClick={() => startEdit(c)} className="text-gray-400 hover:text-white text-xs transition-colors">Edit</button>
                <button onClick={() => setCardClosed(c.id, true)} className="text-gray-400 hover:text-white text-xs transition-colors">Close</button>
                <button onClick={() => remove(c.id)} className="text-gray-500 hover:text-red-400 text-xs transition-colors">Remove</button>
              </div>
            </div>

            {openRates === c.id && (
              <div className="border-t border-gray-800 px-4 py-3 space-y-3">
                <p className="text-xs text-gray-500">Per-merchant rates override the base {c.basePointsPerDollar}× rate</p>
                <div className="flex flex-wrap gap-2">
                  {c.merchantRates.map(r => (
                    <span key={r.id} className="flex items-center gap-1 bg-gray-800 border border-gray-700 rounded-full px-3 py-1 text-xs text-gray-300">
                      {r.merchant}: {r.pointsPerDollar}×
                      <button onClick={() => removeMerchantRate(r.id)} className="text-gray-500 hover:text-red-400 ml-1 leading-none">×</button>
                    </span>
                  ))}
                  {c.merchantRates.length === 0 && <span className="text-gray-600 text-xs">No overrides yet — base rate applies everywhere.</span>}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newMerchant}
                    onChange={e => setNewMerchant(e.target.value)}
                    placeholder="Merchant (e.g. Amazon)"
                    className="input flex-1 text-sm"
                  />
                  <div className="relative w-24">
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={newPoints}
                      onChange={e => setNewPoints(e.target.value)}
                      placeholder="5"
                      className="input w-full pr-5 text-sm"
                    />
                    <span className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 text-xs">×</span>
                  </div>
                  <button
                    onClick={() => addMerchantRate(c.id)}
                    disabled={!newMerchant.trim() || !newPoints.trim()}
                    className="bg-gray-700 hover:bg-gray-600 disabled:opacity-50 text-white px-3 py-1.5 rounded-md text-sm transition-colors"
                  >
                    Add
                  </button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
      {closeErr && <p role="alert" className="text-sm text-red-400">{closeErr}</p>}
      {closed.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-gray-300">Closed cards ({closed.length})</summary>
          <ul className="mt-2 divide-y divide-gray-800">
            {closed.map(c => (
              <li key={c.id} className="flex items-center justify-between gap-3 py-2 text-sm text-gray-300">
                <span>{c.name}{c.last4 ? ` ${c.last4}` : ''}</span>
                <button onClick={() => setCardClosed(c.id, false)} className="text-gray-400 hover:text-white text-xs transition-colors">Reopen</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
