'use client';

import { useState } from 'react';
import { api } from '../ui';

export type CardTie = { cardId: number; accountId: number; links: number; source: 'learned' | 'manual' };
export type TieCard = { id: number; name: string; last4: string | null };
export type TieData = { ties: CardTie[]; removed: { cardId: number; accountId: number }[] };

/** Under an account: "Also pays for: <cards> (learned from N links)", with remove, restore and add by hand. */
export default function CardTies({ accountId, data, cards, ownCardIds, onChanged }: {
  accountId: number; data: TieData; cards: TieCard[]; ownCardIds: Set<number>; onChanged: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState('');
  const name = (id: number) => { const c = cards.find(k => k.id === id); return c ? `${c.name}${c.last4 ? ` ${c.last4}` : ''}` : `card #${id}`; };
  const post = async (body: Record<string, unknown>) => {
    const r = await api<{ error?: string }>('/api/books/bank/card-ties', 'POST', body);
    setMsg(r.ok ? '' : `Failed: ${r.data.error}`); onChanged();
  };
  const mine = data.ties.filter(t => t.accountId === accountId);
  const taken = new Set(data.ties.map(t => t.cardId));
  const addable = cards.filter(c => !ownCardIds.has(c.id) && !taken.has(c.id));
  const restorable = data.removed.filter(r => r.accountId === accountId && !taken.has(r.cardId)).map(r => r.cardId);
  if (!mine.length && !addable.length && !restorable.length) return null;
  return (
    <div className="text-xs text-gray-400">
      {mine.length > 0 && <div>Also pays for: {mine.map((t, i) => (
        <span key={t.cardId}>{i ? ', ' : ''}{name(t.cardId)} ({t.source === 'learned' ? `learned from ${t.links} link${t.links === 1 ? '' : 's'}` : 'added by hand'}) <button className="text-red-300 underline" onClick={() => post({ action: 'remove', cardId: t.cardId })}>remove</button></span>
      ))}</div>}
      {restorable.map(c => <div key={c}>Removed tie: {name(c)} <button className="text-blue-400 underline" onClick={() => post({ action: 'restore', cardId: c })}>restore</button></div>)}
      {addable.length > 0 && (adding
        ? <select className="input" value="" onChange={e => { if (e.target.value) { setAdding(false); post({ action: 'add', cardId: Number(e.target.value), accountId }); } }}>
            <option value="">card paid by this account...</option>{addable.map(c => <option key={c.id} value={c.id}>{name(c.id)}</option>)}
          </select>
        : <button className="text-blue-400 underline" onClick={() => setAdding(true)}>Also pays for a card...</button>)}
      {msg && <div className="text-red-400">{msg}</div>}
    </div>
  );
}
