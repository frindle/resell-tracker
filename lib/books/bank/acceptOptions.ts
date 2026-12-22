// What the "Accept" buttons of an open bank row offer, and how a typed order reference becomes a link request.
// Pure, so the table row and the review card share one list (and the keyboard can pick the nth option).

export type Suggestion =
  | { kind: 'transfer'; txnId: number } | { kind: 'card_payment'; accountId: number; before: boolean } | { kind: 'card_side'; paymentTxnId: number } | { kind: 'order'; orderIds: number[]; late?: boolean } | { kind: 'darkbloom_cost'; orderIds: number[]; exact: boolean } | { kind: 'personal_order'; orderIds: number[]; numbers: (string | null)[]; exact: boolean }
  | { kind: 'split'; orderId: number; subsets: number[][]; amounts: Record<string, number> }
  | { kind: 'receipt_split'; orderId: number; orderCents: number; personalCents: number; certain: boolean; from: 'total' | 'warehouse'; bare?: true }
  | { kind: 'order_set'; sets: { orderId: number; cents: number }[][]; exact: boolean }
  | { kind: 'refund'; returns: { returnId: number; orderId: number; partial?: boolean }[] }
  | { kind: 'pair'; txnId: number }
  | { kind: 'cancel_refund'; orders: { orderId: number; darkbloom: boolean }[] }
  | { kind: 'cashback'; portal: boolean; options: { aggregate: boolean; partial?: boolean; units: { orderId: number; cents: number }[] }[] }
  | { kind: 'deposit'; buyerId: number | null; aliased: boolean; options: { how: string; parts: { orderId: number; cents: number }[]; totalCents: number; shortfallCents: number; bonusCents?: number }[] }
  /** A charge that names another order than the one its amount fits: nothing to accept (no buttons). */
  | { kind: 'named_order'; orderId: number | null; number: string; fitOrderId: number; linked?: boolean }
  /** Like an earlier row the user marked Personal (`txnId`): accepting links this one Personal. */
  | { kind: 'personal_like'; txnId: number; count: number };

export type AcceptOption = { key: string; label: string; body: Record<string, unknown> };

/**
 * Label of one deposit option among several. Up to 3 orders are listed in full; a longer option names only the orders
 * that set it apart from the others (they share most), so the buttons stay short and tell the choices apart.
 */
export function depositLabel(ids: number[], all: number[][]): string {
  if (ids.length <= 3) return `Accept ${ids.map(o => `#${o}`).join('+')}`;
  const inEvery = new Set(ids.filter(o => all.every(x => x.includes(o))));
  const own = ids.filter(o => !inEvery.has(o));
  const shown = own.slice(0, 3).map(o => `#${o}`).join(' ') + (own.length > 3 ? ' …' : '');
  return `Accept ${ids.length} orders${own.length ? `, with ${shown}` : ''}`;
}

/** " + $0.05 bonus" on an option that holds BuyingGroup's pre-scan bonus. */
const bonusText = (cents: number | undefined, fmt: (c: number) => string) => (cents ? ` + ${fmt(cents)} bonus` : '');

/**
 * "Darkbloom purchase" buttons for a charge suggested as a blocked (personal) order: one per order. Each links the charge
 * to that order and marks the order a Darkbloom purchase, so its items and cost go to bloom-ledger. The row shows them
 * only on an account in the books (a Darkbloom cost is a move on a mapped account).
 */
export function darkbloomPurchaseOptions(sg: Suggestion | null | undefined): AcceptOption[] {
  if (!sg || sg.kind !== 'personal_order') return [];
  return sg.orderIds.map((o, i) => ({
    key: `db${o}`, label: `Darkbloom purchase: ${sg.numbers[i] ?? `#${o}`}`,
    body: { action: 'darkbloom_purchase', orderId: o },
  }));
}

/** One entry per Accept button, in the order the row shows them. `fmt` formats cents (the page passes its money()). */
export function acceptOptions(sg: Suggestion | null | undefined, fmt: (cents: number) => string): AcceptOption[] {
  if (!sg) return [];
  const plain = { action: 'accept' };
  switch (sg.kind) {
    case 'order':
      return sg.orderIds.length > 1
        ? sg.orderIds.map(o => ({ key: `o${o}`, label: `Accept #${o}`, body: { action: 'accept', orderId: o } }))
        : [{ key: 'one', label: `Accept #${sg.orderIds[0]}`, body: plain }];
    case 'darkbloom_cost':
      return sg.orderIds.length > 1
        ? sg.orderIds.map(o => ({ key: `o${o}`, label: `Accept #${o} as Darkbloom cost`, body: { action: 'accept', orderId: o } }))
        : [{ key: 'one', label: `Accept #${sg.orderIds[0]} as Darkbloom cost`, body: plain }];
    case 'personal_order':
      return sg.orderIds.length > 1
        ? sg.orderIds.map((o, i) => ({ key: `o${o}`, label: `Accept as personal: ${sg.numbers[i] ?? `#${o}`}`, body: { action: 'accept', orderId: o } }))
        : [{ key: 'one', label: `Accept as personal: ${sg.numbers?.[0] ?? `#${sg.orderIds[0]}`}`, body: plain }];
    case 'split':
      return sg.subsets.map((sub, i) => ({
        key: `s${i}`, label: `Accept ${sub.length} charges (${fmt(sub.reduce((x, id) => x + (sg.amounts[String(id)] ?? 0), 0))})`, body: { action: 'accept', txnIds: sub },
      }));
    case 'order_set':
      return sg.sets.map((set, i) => ({ key: `m${i}`, label: sg.sets.length > 1 ? `Accept ${set.map(p => `#${p.orderId}`).join('+')}` : `Accept ${set.length} orders`, body: { action: 'accept', orderIds: set.map(p => p.orderId) } }));
    case 'receipt_split':
      return [{ key: 'one', label: `Accept (${fmt(sg.orderCents)} order, ${fmt(sg.personalCents)} personal)`, body: plain }];
    case 'refund':
      return sg.returns.length > 1
        ? sg.returns.map(r => ({ key: `r${r.returnId}`, label: `Accept return #${r.returnId}`, body: { action: 'accept', returnId: r.returnId } }))
        : [{ key: 'one', label: `Accept return #${sg.returns[0].returnId}`, body: plain }];
    case 'cancel_refund':
      return sg.orders.length > 1
        ? sg.orders.map(o => ({ key: `o${o.orderId}`, label: `Accept refund of cancelled #${o.orderId}`, body: { action: 'accept', orderId: o.orderId } }))
        : [{ key: 'one', label: `Accept refund of cancelled #${sg.orders[0].orderId}`, body: plain }];
    case 'cashback':
      // A suggestion can carry no options (the one-to-one pass gave its payment to another deposit): nothing to accept.
      if (!sg.options?.length) return [];
      if (sg.options.length === 1) return [{ key: 'one', label: `Accept${sg.options[0].aggregate ? ` ${sg.options[0].units.length} orders` : ''}`, body: plain }];
      // Sets of orders can share an order, so each set is sent whole; single orders keep the one-id body.
      if (sg.options.some(o => o.units.length > 1)) {
        const all = sg.options.map(o => o.units.map(u => u.orderId));
        return all.map((ids, i) => ({ key: `c${i}`, label: depositLabel(ids, all), body: { action: 'accept', orderIds: ids } }));
      }
      return sg.options.map(o => ({ key: `c${o.units[0].orderId}`, label: `Accept #${o.units[0].orderId}`, body: { action: 'accept', orderId: o.units[0].orderId } }));
    case 'deposit':
      if (!sg.options?.length) return [];
      return sg.options.length > 1
        ? sg.options.map((o, i) => ({ key: `d${i}`, label: depositLabel(o.parts.map(p => p.orderId), sg.options.map(x => x.parts.map(p => p.orderId))) + bonusText(o.bonusCents, fmt), body: { action: 'accept', orderIds: o.parts.map(p => p.orderId) } }))
        : [{ key: 'one', label: `Accept ${sg.options[0].parts.length} order${sg.options[0].parts.length === 1 ? '' : 's'}${bonusText(sg.options[0].bonusCents, fmt)}`, body: plain }];
    case 'personal_like':
      return [{ key: 'one', label: 'Accept as personal', body: plain }];
    case 'transfer': case 'pair': case 'card_payment':
      return [{ key: 'one', label: 'Accept', body: plain }];
    default:
      // A kind this build does not know (a newer one saved by another build): no buttons, rather than a page that fails.
      return [];
  }
}

/** "#12" is an order id, "r#7" a return id, "t#407" a bank row to pair as a transfer, "card:12" a card account the row paid (no row on its side), anything else an order number. */
export function linkBody(v: string): Record<string, unknown> {
  const x = v.trim();
  const tr = /^t#(\d+)$/i.exec(x); if (tr) return { action: 'transfer', partnerId: Number(tr[1]) };
  const cp = /^card:(\d+)$/i.exec(x); if (cp) return { action: 'card_payment', cardAccountId: Number(cp[1]) };
  const r = /^r#(\d+)$/i.exec(x); if (r) return { action: 'link', returnId: Number(r[1]) };
  const o = /^#(\d+)$/.exec(x); if (o) return { action: 'link', orderId: Number(o[1]) };
  return { action: 'link', orderNumber: x };
}
