import { money } from '../ui';
import type { Txn } from './txnTypes';
import { LINK_LABEL } from '@/lib/books/bank/orderLinks';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-12-26" as "Dec 26" (with the year when it is not this year); anything else comes back as it was. */
export const dayText = (d: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(d); return m ? `${MON[+m[2] - 1]} ${+m[3]}${+m[1] === new Date().getFullYear() ? '' : `, ${m[1]}`}` : d; };
// "Savings - 2022, Nov 27" for the other row of a transfer or pair; its id only when the list does not have it.
const peerText = (t: Txn, id: number) => { const p = t.peers?.[id]; return p ? `${p.accountName}, ${dayText(p.postedDate)}` : `row #${id}`; };
const cardText = (t: Txn, id: number) => t.cards?.[id] ?? `account #${id}`;
// Who made a match: rules and auto matches get a badge (the Undo button is on every matched row).
const byLabel = (m: string) => (m.startsWith('rule:') ? `rule #${m.slice(5)}` : m.startsWith('auto:') ? 'auto' : null);

/** The status of a bank row: its match status, the suggestion in words, the orders it points at, who matched it and what it links to. Shared by the table and the review card. */
export default function TxnStatus({ t }: { t: Txn }) {
  const sg = t.matchStatus === 'suggested' ? t.suggestion : null;
  return (
    <div>{t.matchStatus}
      {t.amountChanged && <div className="text-xs text-amber-400">the links don't add up to the amount (it may have changed when it posted): check them, Undo to match again</div>}
      {sg?.kind === 'transfer' && <div className="text-xs text-gray-400">{t.amountCents < 0 ? 'transfer to' : 'transfer from'} {peerText(t, sg.txnId)}</div>}
      {sg?.kind === 'card_payment' && <div className="text-xs text-gray-400">card payment to {cardText(t, sg.accountId)} {sg.before ? "(before that card's imported history)" : sg.personalTxnId ? `(its payment row t#${sg.personalTxnId} is marked Personal: undo that and the two can link)` : '(its payment row was not found)'}</div>}
      {sg?.kind === 'card_side' && <div className="text-xs text-amber-400">looks like the card side of the card payment on row #{sg.paymentTxnId}: linking it Personal or elsewhere would count the money twice; Undo that payment first, then pair the two as a transfer</div>}
      {sg?.kind === 'pair' && <div className="text-xs text-gray-400">charge and refund with {peerText(t, sg.txnId)}</div>}
      {sg?.kind === 'personal_like' && <div className="text-xs text-gray-400">Personal, like t#{sg.txnId}</div>}
      {sg?.kind === 'costco_receipt' && (sg.gifts.length
        ? <div className="text-xs text-amber-400">the Costco receipt of {dayText(sg.day)} has gift cards ({sg.gifts.map(g => `${g.name} ${money(g.cents)}`).join(', ')}) but no order has its receipt number: add the order and this row links by itself</div>
        : <div className="text-xs text-gray-400">Costco receipt of {dayText(sg.day)}: no gift cards on it, so probably Personal</div>)}
      {sg?.kind === 'order' && <div className="text-xs text-gray-400">order{sg.orderIds.length > 1 ? 's' : ''}: {sg.orderIds.map(o => `#${o}`).join(', ')}{sg.late ? ' (charged late: exact amount, 8-21 days after the order)' : ''}</div>}
      {sg?.kind === 'darkbloom_cost' && <div className="text-xs text-gray-400">Darkbloom purchase{sg.orderIds.length > 1 ? 's' : ''}: {sg.orderIds.map(o => `#${o}`).join(', ')} (links as a Darkbloom cost)</div>}
      {sg?.kind === 'personal_order' && <div className="text-xs text-gray-400">Personal: blocked order{sg.orderIds.length > 1 ? 's' : ''} {sg.orderIds.map((o, i) => `#${sg.numbers?.[i] ?? o}`).join(', ')}</div>}
      {sg?.kind === 'split' && <div className="text-xs text-gray-400">one of several charges for order #{sg.orderId}{sg.subsets.length > 1 ? ' (two sets fit, pick one)' : ''}</div>}
      {sg?.kind === 'receipt_split' && <div className="text-xs text-gray-400">{sg.from === 'total' ? 'the whole receipt' : 'a warehouse trip'} for order #{sg.orderId}: {money(sg.orderCents)} to the order, {money(sg.personalCents)} personal{sg.from === 'warehouse' ? (sg.bare ? ' (nearest Costco receipt by date, no receipt total read: check the receipt)' : ' (same warehouse, no receipt total read: check the receipt)') : ''}</div>}
      {sg?.kind === 'refund' && <div className="text-xs text-gray-400">refund of return{sg.returns.length > 1 ? 's' : ''}: {sg.returns.map(r => `#${r.returnId} (order #${r.orderId}${r.partial ? ', part of it' : ''})`).join(', ')}</div>}
      {sg?.kind === 'cashback' && sg.options?.length > 0 && <div className="text-xs text-gray-400">{sg.portal ? 'portal ' : ''}cashback for order{sg.options.length > 1 || sg.options[0].units.length > 1 ? 's' : ''}: {sg.options.map(o => o.units.map(u => `#${u.orderId}`).join('+')).join(' or ')}{sg.options.some(o => o.partial) ? ' (rewards redemption: card cashback oldest first, the last order in part)' : sg.options.some(o => o.aggregate) ? ' (several orders that add up exactly)' : ''}</div>}
      {sg?.kind === 'named_order' && <div className="text-xs text-amber-400">{sg.orderId == null
        ? `names order ${sg.number}, not in the tracker: same amount as #${sg.fitOrderId}, check that order's number`
        : sg.linked
          ? `names order #${sg.orderId}, already linked to another row: one of the two links is wrong (the same amount fits #${sg.fitOrderId})`
          : `names order #${sg.orderId}, not #${sg.fitOrderId} (same amount): link it by hand if the card or dates differ`}</div>}
      {sg?.kind === 'deposit' && sg.options?.length > 0 && <div className="text-xs text-gray-400">{sg.aliased ? 'known payee: ' : ''}payout for {sg.options.map(o => `${o.parts.map(p => `#${p.orderId}`).join('+')}${o.shortfallCents > 0 ? ` (short ${money(o.shortfallCents)})` : ''}${o.bonusCents ? ` (+ ${money(o.bonusCents)} bonus)` : ''}`).join(' or ')}{sg.options.some(o => o.how === 'near') ? ' (near miss, check the difference)' : ''}</div>}
      {t.orders && Object.keys(t.orders).length > 0 && <div className="mt-1 space-y-0.5 max-w-xs">
        {Object.entries(t.orders).slice(0, 3).map(([id, o]) => (
          <a key={id} href={`/orders/${id}`} target="_blank" rel="noreferrer" title={o.items ?? undefined}
            className="block text-xs text-blue-300 hover:underline">
            #{id} {o.platform}{o.orderNumber ? ` ${o.orderNumber}` : ''}, {dayText(o.orderDate)}, {money(o.totalCents)}{o.buyer ? `, ${o.buyer}` : ''}
            {o.items && <span className="block text-gray-400 truncate">{o.items}</span>}
          </a>
        ))}
        {Object.keys(t.orders).length > 3 && <div className="text-xs text-gray-400">+{Object.keys(t.orders).length - 3} more orders</div>}
      </div>}
      {t.bloom && <div className="text-xs text-gray-400">bloom-ledger entry #{t.bloom.entryId}{t.bloom.linked ? ' (linked; Undo leaves it)' : t.bloom.receiptDone ? ' (posted here, receipt attached)' : ' (posted here, receipt not uploaded yet)'}{t.bloom.note ? `: ${t.bloom.note}` : ''}</div>}
      {t.links.some(l => byLabel(l.matchedBy)) && <div className="text-xs text-blue-300">matched by {byLabel(t.links.find(l => byLabel(l.matchedBy))!.matchedBy)}</div>}
      {t.links.map(l => <div key={l.id} className="text-xs text-gray-400">{l.kind === 'transfer' ? (t.amountCents < 0 ? 'transfer to' : 'transfer from') : l.kind === 'personal' && t.cardPayment && t.amountCents > 0 ? 'card payment from an account not in Books' : (LINK_LABEL[l.kind] ?? l.kind)}{l.refId ? (l.kind === 'card_payment' ? ` ${cardText(t, l.refId)}` : l.kind === 'transfer' || l.kind === 'reversal_pair' ? ` ${peerText(t, l.refId)}` : ` #${l.refId}`) : ''} {money(l.amountCents)}{l.note ? ` (${l.note})` : ''}</div>)}
    </div>
  );
}
