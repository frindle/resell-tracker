import BankRowButton from '@/components/BankRowButton';
import { booksEnabled } from '@/lib/books/service';
import { loadOrderBankHistory } from '@/lib/books/bank/orderHistory';

const money = (c: number) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;

const SUGGESTED: Record<string, string> = {
  order: 'charge for this order', split: 'one of several charges for this order', receipt_split: 'receipt charge, part for this order',
  personal_order: 'charge for this blocked order (personal)', darkbloom_cost: 'charge for this Darkbloom purchase', refund: 'refund of a return',
  cashback: 'cashback', deposit: 'payout',
};

/**
 * The order's bank rows: what was charged for it, refunded, paid out for the sale or earned as cashback, with the row's
 * account, date and description, and the open rows that suggest it. A charge can be linked or undone here; refunds, payouts
 * and charges shared between orders are handled on the Bank page. Only when books are on.
 */
export default async function OrderBankHistory({ orderId, userId, orderTotalCents }: { orderId: number; userId: number; orderTotalCents: number }) {
  if (!(await booksEnabled(userId))) return null;
  const h = await loadOrderBankHistory(userId, orderId);
  const { charged, refunded, paid, cashback } = h.totals;
  return (
    <div className="border-t border-gray-800 pt-6">
      <div className="bg-gray-900/60 border border-gray-800 rounded-lg p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-gray-200">Bank</h2>
          <a href="/books/bank" className="text-xs text-blue-400 hover:underline">Bank page</a>
        </div>
        {h.linked.length === 0 && h.suggested.length === 0 && <p className="text-xs text-gray-500">No bank row is linked to this order yet.</p>}
        {h.linked.length > 0 && (
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs">
            <span><span className="text-gray-500">Charged</span> <span className="text-gray-200">{money(charged)}</span>{orderTotalCents > 0 && <span className={charged === orderTotalCents ? 'text-emerald-400' : 'text-amber-300'}> of {money(orderTotalCents)}</span>}</span>
            {refunded > 0 && <span><span className="text-gray-500">Refunded</span> <span className="text-gray-200">{money(refunded)}</span></span>}
            {paid > 0 && <span><span className="text-gray-500">Paid out</span> <span className="text-gray-200">{money(paid)}</span></span>}
            {cashback > 0 && <span><span className="text-gray-500">Cashback</span> <span className="text-gray-200">{money(cashback)}</span></span>}
          </div>
        )}
        {h.linked.length > 0 && (
          <ul className="divide-y divide-gray-800 text-xs">
            {h.linked.map(r => (
              <li key={r.txnId} className="py-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <span className="text-gray-400 tabular-nums">{r.postedDate}</span>
                <span className="text-gray-300">{r.account}</span>
                <span className="text-gray-500 truncate max-w-xs" title={r.description}>{r.description}</span>
                <span className={`tabular-nums ${r.txnCents < 0 ? 'text-gray-200' : 'text-emerald-300'}`}>{money(r.txnCents)}</span>
                {r.pending && <span className="text-amber-300">pending</span>}
                <span className="text-gray-600">t#{r.txnId}</span>
                {r.undoable && <BankRowButton txnId={r.txnId} body={{ action: 'reset' }} label="Undo" name={`${r.postedDate} ${money(r.txnCents)}`} confirmText="Undo this link? The charge becomes unmatched again and you can link the right one." />}
                <span className="basis-full text-gray-500">
                  {r.links.map((l, i) => (
                    <span key={i}>{i > 0 ? '; ' : ''}{l.label}{l.returnId ? ` #${l.returnId}` : ''} {money(l.cents)}{l.note ? ` (${l.note})` : ''}{l.by ? ` · ${l.by}` : ''}</span>
                  ))}
                </span>
              </li>
            ))}
          </ul>
        )}
        {h.suggested.length > 0 && (
          <div className="space-y-1">
            <div className="text-xs text-gray-400">Suggested, not accepted yet:</div>
            <ul className="text-xs space-y-0.5">
              {h.suggested.map(r => (
                <li key={r.txnId} className="flex flex-wrap items-baseline gap-x-3">
                  <span className="text-gray-400 tabular-nums">{r.postedDate}</span>
                  <span className="text-gray-300">{r.account}</span>
                  <span className="text-gray-500 truncate max-w-xs" title={r.description}>{r.description}</span>
                  <span className="tabular-nums text-gray-200">{money(r.txnCents)}</span>
                  {r.pending && <span className="text-amber-300">pending</span>}
                  <span className="text-gray-500">{SUGGESTED[r.kind] ?? r.kind}</span>
                  <span className="text-gray-600">t#{r.txnId}</span>
                  {r.txnCents < 0 && !r.pending && ['order', 'split'].includes(r.kind)
                    ? <BankRowButton txnId={r.txnId} body={{ action: 'link', orderId }} label="Link" name={`${r.postedDate} ${money(r.txnCents)}`} />
                    : <a href="/books/bank" className="text-blue-400 hover:underline">Accept on the Bank page</a>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {h.candidates.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-blue-400">Link a charge</summary>
            <p className="text-gray-500 mt-1">Unmatched charges around the order date, the closest amount first.</p>
            <ul className="divide-y divide-gray-800">
              {h.candidates.map(r => (
                <li key={r.txnId} className="py-1.5 flex flex-wrap items-baseline gap-x-3">
                  <span className="text-gray-400 tabular-nums">{r.postedDate}</span>
                  <span className="text-gray-300">{r.account}</span>
                  <span className="text-gray-500 truncate max-w-xs" title={r.description}>{r.description}</span>
                  <span className="tabular-nums text-gray-200">{money(r.txnCents)}</span>
                  <BankRowButton txnId={r.txnId} body={{ action: 'link', orderId }} label="Link" name={`${r.postedDate} ${money(r.txnCents)}`} />
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </div>
  );
}
