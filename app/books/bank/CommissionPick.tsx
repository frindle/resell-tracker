'use client';

import { useEffect, useState } from 'react';
import { money } from '../ui';
import type { Txn } from './txnTypes';

type Owed = { id: number; orderId: number; amountCents: number; payee: string; date: string };

/**
 * "Pay a commission": the unpaid commissions owed whose amount equals this debit exactly. Picking one links the row to it and marks it paid
 * (the commission already posted the expense, so the row adds none). Nothing shows when no owed commission has this amount.
 */
export default function CommissionPick({ t, onPick }: { t: Txn; onPick: (body: Record<string, unknown>) => void }) {
  const [items, setItems] = useState<Owed[]>([]);
  useEffect(() => {
    if (t.amountCents >= 0 || !t.mapped) return;
    let live = true;
    fetch('/api/books/commissions', { cache: 'no-store' }).then(r => r.json()).then(d => {
      if (live) setItems(((d.owed ?? []) as Owed[]).filter(c => c.amountCents === Math.abs(t.amountCents)));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [t.amountCents, t.mapped, t.id]);
  if (items.length === 0) return null;
  return (
    <div className="space-y-1">
      <div className="text-gray-400">Pay a commission</div>
      {items.map(c => (
        <button key={c.id} className="text-blue-400 block text-left" title="Links this debit to the commission and marks it paid"
          onClick={() => onPick({ action: 'commission', commissionId: c.id })}>{c.payee}, order #{c.orderId}, {money(c.amountCents)}</button>
      ))}
    </div>
  );
}
