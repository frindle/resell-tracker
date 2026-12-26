// Pure: the saved opening balance next to the real figures. Money owed is negative on both sides, like the ledger's credit side.
import type { LedgerLineRow } from '../types.ts';

export type TieInput = {
  /** key -> the real figure the owner typed (cents, owed is negative). Keys are the TieRow keys. */
  actual: Record<string, number>;
  /** Orders the owner found when counting the goods and gift cards. null = not counted yet. */
  counted: number[] | null;
  /** Counted things no order in the opening covers. */
  extra: { label: string; cents: number }[];
};
export const EMPTY_TIE: TieInput = { actual: {}, counted: null, extra: [] };

export type TieRow = {
  key: string; section: 'bank' | 'card' | 'loan' | 'group' | 'inventory' | 'other';
  name: string; openingCents: number; realCents: number | null; realSource: string | null; differenceCents: number | null;
};
export type StockLine = { orderId: number; cents: number; label: string; counted: boolean | null };
export type TieOut = {
  entryId: number; date: string;
  rows: TieRow[]; stock: StockLine[]; extra: TieInput['extra'];
  equity: {
    /** Balance of Opening balance equity now (a positive number = owned more than owed). */
    balanceCents: number;
    /** What the opening entry put there; the rows' openingCents add up to it. */
    fromOpeningCents: number;
    /** Entries other than the opening on the account. */
    otherCents: number;
    /** The part explained by real figures, the sum of the differences, and the opening amounts nobody checked. The three add up. */
    explainedCents: number; differenceCents: number; uncheckedCents: number;
    notChecked: number;
  };
  /** Every row has a real figure. */
  complete: boolean;
};

export type Expected = { key: string; section: TieRow['section']; name: string; systemKey: string | null; accountId: number | null };

export function buildTieOut(i: {
  entryId: number; date: string;
  /** Every ledger line of the user (reversals included), for the equity account's balance. */
  lines: readonly LedgerLineRow[];
  /** Accounts that must be listed even when the opening has nothing for them: a forgotten account is the usual gap. */
  expected: Expected[];
  /** key -> a real figure the app already holds (statement balance, year-end record). A typed one wins. */
  known: Map<string, { cents: number; source: string }>;
  input: TieInput;
  orderLabel: (id: number) => string;
}): TieOut {
  const mine = i.lines.filter(l => l.entryId === i.entryId);
  const stock = new Map<number, number>();
  let loose = 0;
  const acct = new Map<number, { systemKey: string | null; name: string; cents: number }>();
  for (const l of mine) {
    if (l.systemKey === 'opening_balance_equity') continue;
    if (l.systemKey === 'inventory_goods' || l.systemKey === 'inventory_giftcards') {
      if (l.orderId == null) loose += l.amountCents; else stock.set(l.orderId, (stock.get(l.orderId) ?? 0) + l.amountCents);
      continue;
    }
    const a = acct.get(l.accountId) ?? { systemKey: l.systemKey, name: l.accountName, cents: 0 };
    a.cents += l.amountCents;
    acct.set(l.accountId, a);
  }
  const rows: TieRow[] = [];
  const push = (key: string, section: TieRow['section'], name: string, opening: number) => {
    const typed = i.input.actual[key], k = i.known.get(key);
    const real = typed ?? k?.cents ?? null;
    rows.push({ key, section, name, openingCents: opening, realCents: real, realSource: typed != null ? 'typed here' : k?.source ?? null, differenceCents: real == null ? null : opening - real });
  };
  const used = new Set<number>();
  for (const e of i.expected) {
    const hit = [...acct].find(([id, a]) => (e.systemKey ? a.systemKey === e.systemKey : id === e.accountId));
    if (hit) used.add(hit[0]);
    push(e.key, e.section, e.name, hit?.[1].cents ?? 0);
  }
  for (const [id, a] of [...acct].sort((x, y) => x[1].name.localeCompare(y[1].name))) {
    if (used.has(id)) continue;
    const group = a.systemKey?.startsWith('buyer:') || a.systemKey === 'ar_unassigned';
    push(group ? `group:${id}` : `account:${id}`, group ? 'group' : 'other', a.systemKey === 'ar_unassigned' ? 'Sold orders with no group set' : a.name, a.cents);
  }
  const counted = i.input.counted ? new Set(i.input.counted) : null;
  const stockLines: StockLine[] = [...stock].map(([orderId, cents]) => ({ orderId, cents, label: i.orderLabel(orderId), counted: counted ? counted.has(orderId) : null })).sort((a, b) => a.orderId - b.orderId);
  const sum = <T>(a: readonly T[], f: (x: T) => number) => a.reduce((s, x) => s + f(x), 0);
  const stockCents = sum(stockLines, l => l.cents) + loose;
  const real = counted ? sum(stockLines.filter(l => l.counted), l => l.cents) + sum(i.input.extra, e => e.cents) : null;
  rows.push({ key: 'inventory', section: 'inventory', name: 'Goods and gift cards on hand', openingCents: stockCents, realCents: real, realSource: real == null ? null : 'counted list', differenceCents: real == null ? null : stockCents - real });

  const eq = (l: LedgerLineRow) => l.systemKey === 'opening_balance_equity';
  const fromOpening = 0 - sum(mine.filter(eq), l => l.amountCents);
  const balance = 0 - sum(i.lines.filter(eq), l => l.amountCents);
  const open = rows.filter(r => r.realCents == null);
  return {
    entryId: i.entryId, date: i.date, rows, stock: stockLines, extra: i.input.extra,
    equity: {
      balanceCents: balance, fromOpeningCents: fromOpening, otherCents: balance - fromOpening,
      explainedCents: sum(rows, r => r.realCents ?? 0), differenceCents: sum(rows, r => r.differenceCents ?? 0), uncheckedCents: sum(open, r => r.openingCents), notChecked: open.length,
    },
    complete: open.length === 0,
  };
}
