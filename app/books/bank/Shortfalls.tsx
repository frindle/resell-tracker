'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Table, api, money } from '../ui';

type Deposit = { txnId: number; shortCents: number; orders: { orderId: number; shortCents: number }[]; postedDate: string; description: string; amountCents: number };
type Brief = { orderId: number; orderNumber: string | null; platform: string; item: string | null; buyer: string | null; paidDay: string; paidCents: number; openCents: number };
type Aging = { buyerId: number | null; buyer: string | null; totalCents: number; oldestDay: string; orders: { orderId: number; paidDay: string; openCents: number; partial: boolean }[] };
type Known = Brief & { saleCents: number; shortCents: number };
type Dbm = { months: { month: string; earnedCents: number; receivedCents: number; pieces: number; owedCents: number }[]; balanceCents: number };
type Uncharged = { rows: { orderId: number; orderNumber: string | null; orderDate: string; cardName: string; item: string | null; expectedCents: number; chargedCents: number; status: 'none' | 'short' }[]; unlinked: number };
type CancelledNoRefund = { orderId: number; orderNumber: string | null; platform: string; chargedCents: number; lastChargeDate: string; daysSince: number; darkbloom: boolean };
type BfmrEmail = { day: string; emailCents: number; trackerCents: number; diffCents: number; orders: { orderId: number; emailCents: number | null; trackerCents: number | null }[] };
type PaidCheck = { orderId: number; orderNumber: string | null; platform: string | null; item: string | null; buyer: string | null; trackerCents: number | null; groupCents: number; diffCents: number; payments: { group: string | null; paidDay: string; cents: number }[] };
type Data = { bfmrEmail: BfmrEmail[]; paidCheck: PaidCheck[]; deposits: Deposit[]; aging: Aging[]; agingPreFeed: Aging[]; known: Known[]; uncharged: Uncharged; cancelledNoRefund: CancelledNoRefund[]; darkbloom: Dbm };

/** The Shortfalls tab: deposits that paid less than the orders were owed, orders waiting too long, known short payouts, Darkbloom. */
export default function Shortfalls({ onChanged }: { onChanged: () => void }) {
  const [d, setD] = useState<Data | null>(null);
  const [msg, setMsg] = useState('');
  const [showPreFeed, setShowPreFeed] = useState(false);
  const load = useCallback(async () => { const r = await api<Data>('/api/books/bank/shortfalls'); if (r.ok) setD(r.data as unknown as Data); else setMsg(`Could not load: ${(r.data as { error?: string }).error ?? 'error'}`); }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (txnId: number, body: Record<string, unknown>) => {
    const r = await api<{ error?: string }>(`/api/books/bank/transactions/${txnId}`, 'PATCH', body);
    setMsg(r.ok ? '' : `Failed: ${r.data.error}`);
    await load(); onChanged();
  };
  if (!d) return <div className="text-sm text-gray-400">{msg || 'Loading...'}</div>;
  const agingRow = (g: Aging) => (
    <div key={String(g.buyerId)} className="space-y-1">
      <div className="text-sm text-gray-200">{g.buyer ?? 'No buyer'}: {money(g.totalCents)} over {g.orders.length} order{g.orders.length === 1 ? '' : 's'}, oldest paid {g.oldestDay}</div>
      <div className="text-xs text-gray-400">{g.orders.map(o => `#${o.orderId} ${o.paidDay} ${money(o.openCents)}${o.partial ? ' (rest)' : ''}`).join('; ')}</div>
    </div>
  );
  return (
    <div className="space-y-6">
      {msg && <div className="text-xs text-red-400">{msg}</div>}

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Deposit shortfalls</h2>
        <p className="text-xs text-gray-400">A deposit that paid less than the orders it was linked to. Fee posts the difference to commissions, Returns to returns and allowances, More coming leaves the order undeposited (it shows in aging below), Wrong match undoes the link. A month cannot lock while one is open.</p>
        {d.deposits.length === 0 ? <div className="text-xs text-gray-400">None open.</div> : (
          <Table head={['Date', 'Deposit', 'Short', 'Orders', 'Choose']} rows={d.deposits.map(x => [
            x.postedDate,
            <div key="d"><div>{money(x.amountCents)}</div><div className="text-xs text-gray-400">{x.description}</div></div>,
            <span key="s" className="text-amber-300">{money(x.shortCents)}</span>,
            x.orders.map(o => `#${o.orderId} (${money(o.shortCents)})`).join(', '),
            <div key="c" className="flex flex-wrap gap-2 text-xs">
              <button className="text-blue-400" onClick={() => act(x.txnId, { action: 'shortfall', choice: 'fee' })}>Fee</button>
              <button className="text-blue-400" onClick={() => act(x.txnId, { action: 'shortfall', choice: 'returns' })}>Returns</button>
              <button className="text-blue-400" onClick={() => act(x.txnId, { action: 'shortfall', choice: 'more' })}>More coming</button>
              <button className="text-gray-400" onClick={() => act(x.txnId, { action: 'reset' })}>Wrong match</button>
            </div>,
          ])} />
        )}
      </div>

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Paid, not deposited (over 21 days)</h2>
        {d.aging.length === 0 ? <div className="text-xs text-gray-400">Nothing is overdue.</div> : d.aging.map(agingRow)}
        {d.agingPreFeed.length > 0 && (
          <div className="space-y-1">
            <button className="text-xs text-blue-400" onClick={() => setShowPreFeed(v => !v)}>
              {showPreFeed ? 'Hide' : 'Show'} {d.agingPreFeed.reduce((a, g) => a + g.orders.length, 0)} orders paid before your bank history starts (treated as deposited)
            </button>
            {showPreFeed && d.agingPreFeed.map(agingRow)}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Short payouts the sync already knew about</h2>
        <p className="text-xs text-gray-400">Final payout was less than the sale price. Already booked to returns and allowances; listed for information.</p>
        {d.known.length === 0 ? <div className="text-xs text-gray-400">None.</div> : (
          <Table head={['Order', 'Buyer', 'Paid', 'Sale', 'Short']} rows={d.known.map(k => [
            `#${k.orderId}${k.orderNumber ? ` ${k.orderNumber}` : ''}`, k.buyer ?? '-', `${k.paidDay} ${money(k.paidCents)}`, money(k.saleCents), money(k.shortCents),
          ])} />
        )}
      </div>

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Orders with no card charge</h2>
        <p className="text-xs text-gray-400">Orders on a card linked to a bank feed account whose charge never showed up, or showed up short, once the matching window and a few days of posting lag have passed. Split shipments count by their total.{d.uncharged.unlinked > 0 ? ` ${d.uncharged.unlinked} order${d.uncharged.unlinked === 1 ? ' is' : 's are'} on a card with no feed account and ${d.uncharged.unlinked === 1 ? 'is' : 'are'} left out.` : ''}</p>
        {d.uncharged.rows.length === 0 ? <div className="text-xs text-gray-400">None.</div> : (
          <Table head={['Order', 'Date', 'Card', 'Item', 'Expected', 'Charged', 'Status']} rows={d.uncharged.rows.map(u => [
            <Link key="o" href={`/orders/${u.orderId}`} className="text-blue-400">{u.orderNumber ? `#${u.orderNumber}` : `#${u.orderId}`}</Link>,
            u.orderDate, u.cardName, u.item ?? '-', money(u.expectedCents), money(u.chargedCents),
            <span key="s" className="text-amber-300">{u.status === 'none' ? 'No charge' : 'Short'}</span>,
          ])} />
        )}
      </div>

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Cancelled but charged, no refund yet</h2>
        <p className="text-xs text-gray-400">Cancelled orders whose card charge you linked, with no refund credit linked 10 or more days after the charge. Link the credit when it arrives (the matcher offers it on the same card, from the same merchant, for the same amount); until then the card statement is ahead of the books by this amount.</p>
        {d.cancelledNoRefund.length === 0 ? <div className="text-xs text-gray-400">None.</div> : (
          <Table head={['Order', 'Last charge', 'Days', 'Charged']} rows={d.cancelledNoRefund.map(c => [
            <Link key="o" href={`/orders/${c.orderId}`} className="text-blue-400">{c.orderNumber ? `#${c.orderNumber}` : `#${c.orderId}`}</Link>,
            c.lastChargeDate, String(c.daysSince), <span key="a" className="text-amber-300">{money(c.chargedCents)}{c.darkbloom ? ' (Darkbloom)' : ''}</span>,
          ])} />
        )}
      </div>

      {d.bfmrEmail.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-base font-medium text-gray-100">BFMR payment emails that disagree with the tracker</h2>
          <p className="text-xs text-gray-400">BFMR's payment email against the same payment rebuilt from the stored reservations (last 200 days). Nothing is changed; a difference is a BFMR error or a tracker bug to look at.</p>
          <Table head={['Day', 'Email', 'Tracker', 'Difference', 'Orders']} rows={d.bfmrEmail.map(x => [
            x.day, money(x.emailCents), money(x.trackerCents), <span key="d" className="text-amber-300">{money(x.diffCents)}</span>,
            x.orders.length === 0 ? 'Total only, no batch with this amount' : x.orders.map(o => `#${o.orderId} email ${o.emailCents == null ? '-' : money(o.emailCents)}, tracker ${o.trackerCents == null ? 'none' : money(o.trackerCents)}`).join('; '),
          ])} />
        </div>
      )}

      {d.paidCheck.length > 0 && (
        <div className="space-y-2">
          <h2 className="text-base font-medium text-gray-100">Orders where the group's payments disagree with the paid amount</h2>
          <p className="text-xs text-gray-400">The paid amount on the order against the sum of the groups' payments for it (last 200 days, up to today). Left out: BG's 5 cent tracking rewards and BFMR's two-day guesses. Report only: nothing changes on its own.</p>
          <Table head={['Order', 'Buyer', 'Tracker paid', 'Group paid', 'Difference', 'Payments']} rows={d.paidCheck.map(x => [
            <Link key="o" href={`/orders/${x.orderId}`} className="text-blue-400">{x.orderNumber ? `#${x.orderNumber}` : `#${x.orderId}`}</Link>,
            x.buyer ?? '-', x.trackerCents == null ? 'not paid in tracker' : money(x.trackerCents), money(x.groupCents), <span key="d" className="text-amber-300">{money(x.diffCents)}</span>,
            x.payments.map(p => `${p.group ?? 'group'} ${p.paidDay} ${money(p.cents)}`).join(', '),
          ])} />
        </div>
      )}

      <div className="space-y-2">
        <h2 className="text-base font-medium text-gray-100">Darkbloom balance and payouts received</h2>
        <p className="text-xs text-gray-400">Added: earnings less API spend on the Darkbloom balance (1500). Received: payouts you linked from the bank feed, any number of pieces. Still owed is the running 1500 balance, {money(d.darkbloom.balanceCents)} now. Link a piece with More, Darkbloom payout on a credit row.</p>
        {d.darkbloom.months.length === 0 ? <div className="text-xs text-gray-400">No Darkbloom activity yet.</div> : (
          <Table head={['Month', 'Added', 'Received', 'Pieces', 'Still owed']} rows={d.darkbloom.months.map(m => [m.month, money(m.earnedCents), money(m.receivedCents), String(m.pieces), money(m.owedCents)])} />
        )}
      </div>
    </div>
  );
}
