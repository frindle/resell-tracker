'use client';

import { useEffect, useState } from 'react';
import type { SettingsView } from '@/lib/buyToday/load';
import type { CapPeriod, CardPrefs } from '@/lib/buyToday/prefs';

type View = SettingsView;
const GROUP_NAMES = { bfmr: 'BFMR', bg: 'BuyingGroup', bigsky: 'BigSky' } as const;
const PEOPLE_TEXT = { none: '', both: 'Limits are shared.', waiting: 'Waiting for them to mark you too.', asked: 'They marked you. Tick to share limits.' } as const;

function Num({ label, value, onChange, step = '1' }: { label: string; value: number | undefined; onChange: (v: number | undefined) => void; step?: string }) {
  return (
    <label className="block text-xs text-gray-400 space-y-1"><span className="block">{label}</span>
      <input className="input w-full" type="number" min="0" step={step} value={value ?? ''} onChange={e => onChange(e.target.value === '' ? undefined : Number(e.target.value))} />
    </label>
  );
}
function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return <label className="flex items-start gap-2 text-sm text-gray-200 py-1"><input type="checkbox" className="mt-1 shrink-0" checked={checked} onChange={e => onChange(e.target.checked)} /><span className="min-w-0">{children}</span></label>;
}
const Heading = ({ children }: { children: React.ReactNode }) => <h3 className="text-sm font-semibold text-white">{children}</h3>;

export default function BuySettings({ onSaved }: { onSaved: () => void }) {
  const [v, setV] = useState<View | null>(null);
  const [msg, setMsg] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch('/api/buy-today/settings', { cache: 'no-store' }).then(async r => { if (!r.ok) throw new Error(); setV(await r.json()); }).catch(() => setMsg('The settings could not be loaded.'));
  }, []);

  if (!v) return msg ? <p className="text-sm text-red-400">{msg}</p> : null;
  const p = v.prefs;
  const set = (x: Partial<View['prefs']>) => { setMsg(''); setV({ ...v, prefs: { ...p, ...x } }); };
  const setCard = (id: number, x: CardPrefs) => set({ cards: { ...p.cards, [id]: { ...p.cards[id], ...x } } });

  async function save() {
    setSaving(true);
    try {
      const r = await fetch('/api/buy-today/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefs: p, bfmrSchedule: v!.bfmrSchedule }) });
      const j = await r.json();
      if (!r.ok) throw new Error();
      setV(j); setMsg('Saved.'); onSaved();
    } catch { setMsg('The settings could not be saved.'); } finally { setSaving(false); }
  }

  return (
    <details className="bg-gray-900 border border-gray-800 rounded-xl px-4">
      <summary className="cursor-pointer py-3 text-sm font-medium text-gray-200">My settings</summary>
      <div className="border-t border-gray-800 py-4 space-y-6">
        <section className="space-y-1">
          <Heading>Stores I buy at</Heading>
          <div className="grid sm:grid-cols-2 gap-x-6">
            {v.stores.map(s => (
              <Check key={s.key} checked={p.stores[s.key] === true} onChange={on => set({ stores: { ...p.stores, [s.key]: on } })}>
                {s.name}{s.note && <span className="block text-xs text-gray-500">{s.note}</span>}
              </Check>
            ))}
          </div>
        </section>

        <section className="space-y-2">
          <Heading>Memberships</Heading>
          <label className="block text-xs text-gray-400 space-y-1"><span className="block">Costco</span>
            <select className="input w-full sm:w-64" value={p.costco} onChange={e => set({ costco: e.target.value as typeof p.costco })}>
              <option value="none">None</option><option value="member">Member</option><option value="executive">Executive</option>
            </select>
          </label>
          <Check checked={p.samsClub} onChange={samsClub => set({ samsClub })}>Sam’s Club</Check>
        </section>

        <section className="space-y-2">
          <Heading>Limits</Heading>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            <Num label="Least profit per item, $" step="0.01" value={p.minProfit} onChange={n => set({ minProfit: n ?? 0 })} />
            <Num label="Most units of one item" value={p.maxUnits} onChange={n => set({ maxUnits: n ?? 1 })} />
          </div>
          <p className="text-xs text-gray-500">The most each group may owe me, in dollars. Blank means no limit.</p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {(Object.keys(GROUP_NAMES) as (keyof typeof GROUP_NAMES)[]).map(g => <Num key={g} label={GROUP_NAMES[g]} value={p.groupCaps[g]} onChange={n => set({ groupCaps: { ...p.groupCaps, [g]: n } })} />)}
          </div>
        </section>

        <section className="space-y-3">
          <Heading>My cards</Heading>
          {v.cards.length === 0 && <p className="text-sm text-gray-400">No cards yet. Add one on the <a href="/cards" className="text-blue-400">Cards</a> page.</p>}
          {v.cards.map(c => {
            const cp = p.cards[c.id] ?? {};
            const only = cp.stores ?? c.guessedStores;
            const cap = cp.caps?.[0];
            const setCap = (x: Partial<NonNullable<typeof cap>>) => {
              const next = { store: '', period: 'year' as CapPeriod, amount: 0, rateAfter: 1, ...cap, ...x };
              setCard(c.id, { caps: [next, ...(cp.caps?.slice(1) ?? [])] });
            };
            return (
              <details key={c.id} className="border border-gray-800 rounded-lg px-3">
                <summary className="cursor-pointer py-2 text-sm text-gray-200">{c.name}{c.last4 ? ` ··${c.last4}` : ''}<span className="text-xs text-gray-500"> {only.length ? `only at ${only.map(k => v.stores.find(s => s.key === k)?.name ?? k).join(', ')}` : 'any store'}</span></summary>
                <div className="pb-3 space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <Num label="Credit limit, $" value={cp.creditLimit} onChange={n => setCard(c.id, { creditLimit: n })} />
                    <Num label="Bill due on day" value={cp.dueDay} onChange={n => setCard(c.id, { dueDay: n })} />
                    <Num label="A point is worth, cents" step="0.1" value={cp.pointCents} onChange={n => setCard(c.id, { pointCents: n })} />
                  </div>
                  <label className="block text-xs text-gray-400 space-y-1"><span className="block">Use it at</span>
                    <select className="input w-full sm:w-64" value={only[0] ?? ''} onChange={e => setCard(c.id, { stores: e.target.value ? [e.target.value] : [] })}>
                      <option value="">Any store</option>{v.stores.map(s => <option key={s.key} value={s.key}>Only {s.name}</option>)}
                    </select>
                  </label>
                  <p className="text-xs text-gray-500">If the card’s rate drops after some spending:</p>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <Num label="Spending cap, $" value={cap?.amount || undefined} onChange={n => (n ? setCap({ amount: n }) : setCard(c.id, { caps: cp.caps?.slice(1) ?? [] }))} />
                    <label className="block text-xs text-gray-400 space-y-1"><span className="block">Every</span>
                      <select className="input w-full" disabled={!cap} value={cap?.period ?? 'year'} onChange={e => setCap({ period: e.target.value as CapPeriod })}><option value="month">Month</option><option value="quarter">Quarter</option><option value="year">Year</option></select>
                    </label>
                    <label className="block text-xs text-gray-400 space-y-1"><span className="block">At</span>
                      <select className="input w-full" disabled={!cap} value={cap?.store ?? ''} onChange={e => setCap({ store: e.target.value })}><option value="">Any store</option>{v.stores.map(s => <option key={s.key} value={s.key}>{s.name}</option>)}</select>
                    </label>
                    <Num label="Rate after, %" step="0.1" value={cap?.rateAfter} onChange={n => { if (cap) setCap({ rateAfter: n ?? 0 }); }} />
                  </div>
                </div>
              </details>
            );
          })}
        </section>

        {v.people.length > 0 && (
          <section className="space-y-1">
            <Heading>Same household</Heading>
            <p className="text-xs text-gray-500">Some stores count limits per household. When you both tick each other, your orders share one limit. Nobody sees the other’s costs, cards or groups, but a store’s limit or cancel can show that something was bought.</p>
            {v.people.map(u => (
              <Check key={u.id} checked={p.household.includes(u.id)} onChange={on => set({ household: on ? [...p.household, u.id] : p.household.filter(x => x !== u.id) })}>
                {u.name}{PEOPLE_TEXT[u.state] && <span className="text-xs text-gray-500"> {PEOPLE_TEXT[u.state]}</span>}
              </Check>
            ))}
          </section>
        )}

        <section className="space-y-1">
          <Heading>Price history</Heading>
          <Check checked={v.bfmrSchedule} onChange={bfmrSchedule => { setMsg(''); setV({ ...v, bfmrSchedule }); }}>
            Record BFMR prices every 6 hours<span className="block text-xs text-gray-500">Uses your BFMR API key in the background. Off, prices are recorded only when you open a deal page.</span>
          </Check>
        </section>

        <div className="flex items-center gap-3">
          <button onClick={save} disabled={saving} className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-sm px-4 py-2 rounded-md">Save</button>
          {msg && <span role="status" className="text-sm text-gray-300">{msg}</span>}
        </div>
      </div>
    </details>
  );
}
