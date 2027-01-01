'use client';

import { useEffect, useRef, useState } from 'react';
import { money } from '../ui';
import { acceptOptions, darkbloomPurchaseOptions } from '@/lib/books/bank/acceptOptions';
import { isOpenTxn, type Txn } from './txnTypes';
import LinkPicker from './LinkPicker';
import CommissionPick from './CommissionPick';

export type RowHandlers = {
  act: (id: number, body: Record<string, unknown>) => unknown;
  startPick: (t: Txn) => unknown;
  startRule: (t: Txn) => unknown;
  startCost: (t: Txn) => unknown;
  startSplit: (t: Txn) => unknown;
  startDarkbloom: (t: Txn) => unknown;
  cardAccts?: { id: number; name: string }[]; // card accounts in Books, for "Card payment to"
};

/**
 * The buttons of a bank row: the Accept options, Personal and More (link to an order, pick orders, rule, cost entry, ignore), or Undo.
 * The table shows More as a dropdown; the review card passes `inline` and shows it open.
 */
export default function RowActions({ t, h, inline = false }: { t: Txn; h: RowHandlers; inline?: boolean }) {
  const { act, startPick, startRule, startCost, startSplit, startDarkbloom } = h;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  // The dropdown closes on Esc, a click outside it, its x or any action in it.
  useEffect(() => {
    if (!open || inline) return;
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, [open, inline]);
  const sg = t.matchStatus === 'suggested' ? t.suggestion : null;
  const isOpen = isOpenTxn(t);
  const personal = (cls: string) => t.cardPayment && t.amountCents > 0
    ? <button className={cls} title="A payment onto this card from an account not in Books. Booked as a transfer: not a draw or a contribution." onClick={() => act(t.id, { action: 'personal' })}>Card payment</button>
    : <button className={cls} onClick={() => act(t.id, { action: 'personal' })}>Personal</button>;
  const dbOpts = isOpen && t.amountCents < 0 && t.mapped ? darkbloomPurchaseOptions(sg) : [];
  const menu = (
    <>
      {t.matchStatus === 'suggested' && personal('text-amber-300 block')}
      {dbOpts.map(o => (
        <button key={o.key} className="text-blue-400 text-left block" title="Links this charge to the order and marks the order a Darkbloom purchase: its items, cost and order link go to bloom-ledger (category Supplies; change it on the order)."
          onClick={() => { if (confirm('Mark this order a Darkbloom purchase? Its items and cost go to bloom-ledger.')) act(t.id, o.body); }}>{o.label}</button>
      ))}
      {t.amountCents !== 0 && (open || inline) && <LinkPicker t={t} focus={!inline} onPick={body => { setOpen(false); act(t.id, body); }} />}
      {t.amountCents < 0 && !t.onCard && !!h.cardAccts?.length && (open || inline) && (
        <label className="block text-gray-300" title="This debit paid a card in Books whose side has no row (its history starts later, or the text names several cards).">Card payment to{' '}
          <select className="input" value="" onChange={e => { const id = Number(e.target.value); if (id) { setOpen(false); act(t.id, { action: 'card_payment', cardAccountId: id }); } }}>
            <option value="">pick a card</option>
            {h.cardAccts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      )}
      {t.amountCents < 0 && t.mapped && (open || inline) && <CommissionPick t={t} onPick={body => { setOpen(false); act(t.id, body); }} />}
      {t.amountCents > 0 && t.depositable && <button className="text-blue-400 block" onClick={() => startPick(t)}>Pick orders this paid</button>}
      {t.amountCents > 0 && t.mapped && <button className="text-blue-400 block" onClick={() => { if (confirm('Link this credit as a Darkbloom payout?')) act(t.id, { action: 'darkbloom' }); }}>Darkbloom payout (link only)</button>}
      {t.amountCents > 0 && t.mapped && <button className="text-blue-400 block" onClick={() => act(t.id, { action: 'interest' })}>Interest earned</button>}
      {t.amountCents > 0 && t.mapped && <button className="text-blue-400 block" title="Resale cash back that belongs to no one order, such as a gift card shop's rewards. Books it as other income." onClick={() => act(t.id, { action: 'cash_back' })}>Cash back (no order)</button>}
      {t.amountCents < 0 && t.mapped && <button className="text-blue-400 block" title="Enter the top-up in bloom-ledger too: its tally books it as your contribution, this moves it onto this account." onClick={() => { if (confirm('Link this charge as a Darkbloom balance top-up? Enter it in bloom-ledger too.')) act(t.id, { action: 'darkbloom_topup' }); }}>Darkbloom top-up (link only)</button>}
      {t.amountCents < 0 && t.mapped && sg?.kind !== 'darkbloom_cost' && <button className="text-blue-400 block" title="Posts a cost entry to bloom-ledger with the receipt you attach (or links an entry it already has), and links this charge to it." onClick={() => startDarkbloom(t)}>Darkbloom cost: post to ledger</button>}
      {t.amountCents < 0 && t.mapped && <button className="text-blue-400 block" title="Pays the electric bill: clears Utilities payable on the Darkbloom tab." onClick={() => { if (confirm('Link this debit as a utility payment?')) act(t.id, { action: 'utility' }); }}>Utility payment</button>}
      <button className="text-blue-400 block" onClick={() => startRule(t)}>Make a rule from this</button>
      {t.amountCents < 0 && t.mapped && <button className="text-blue-400 block" onClick={() => startCost(t)}>Make a cost entry</button>}
      {t.amountCents !== 0 && <button className="text-blue-400 block" onClick={() => startSplit(t)}>Split into parts</button>}
      <div className="text-gray-400 max-w-56">{t.amountCents < 0 ? 'Pays part or all of one order.' : 'A return\'s refund, or the sale\'s payment for an order with no return (marks a direct sale paid).'}</div>
      {t.mapped
        ? <>
            <div className="text-amber-300 max-w-56">This account is in your books. Ignoring hides real money; use Personal or link it. Duplicates only.</div>
            <button className="text-gray-300 block" onClick={() => { if (confirm('Mark this row a duplicate of another row and ignore it?')) act(t.id, { action: 'ignore', duplicate: true }); }}>Ignore (duplicate)</button>
          </>
        : <button className="text-gray-300 block" onClick={() => act(t.id, { action: 'ignore' })}>Ignore</button>}
    </>
  );
  return (
    <div className="flex flex-wrap gap-2 text-xs max-md:[&_button]:min-h-11">
      {(() => { const opts = acceptOptions(sg, money); return opts.map((o, i) => <button key={o.key} className="text-blue-300 border border-blue-500 rounded-md px-3 py-1 text-left break-words max-w-full" title={Array.isArray(o.body.orderIds) ? (o.body.orderIds as number[]).map(x => `#${x}`).join(' + ') : undefined} onClick={() => act(t.id, o.body)}>{inline && opts.length > 1 ? `${i + 1}. ` : ''}{o.label}</button>); })()}
      {isOpen && <>
        {t.matchStatus === 'unmatched' && personal('text-amber-300 border border-amber-700 rounded-md px-3 py-1')}
        {inline
          ? <div className="basis-full space-y-1 border-t border-gray-800 pt-2 mt-1">{menu}</div>
          : <span ref={ref} className="md:relative inline-block" data-more>
              <button className="text-gray-300 border border-gray-700 rounded-md px-3 py-1" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? '▾' : '▸'} More</button>
              {open && <div className="absolute right-0 top-full mt-1 w-72 max-md:inset-x-2 max-md:w-auto bg-gray-900 border border-gray-700 rounded-md p-2 pr-6 space-y-1 z-20 text-left whitespace-normal"
                onClick={e => { const b = (e.target as Element).closest('button'); if (b && !b.closest('form')) setOpen(false); }}>
                <button className="absolute top-1 right-2 text-gray-400 hover:text-gray-200" aria-label="Close" title="Close (Esc)">×</button>
                {menu}
              </div>}
            </span>}
      </>}
      {(t.matchStatus === 'matched' || t.matchStatus === 'ignored') && <button className="text-gray-400" onClick={() => act(t.id, { action: 'reset' })}>Undo</button>}
    </div>
  );
}
