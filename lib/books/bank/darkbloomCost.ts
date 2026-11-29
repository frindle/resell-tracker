// "Darkbloom cost" on a bank row that has no order: the bloom-ledger entry the tracker posts for it. Pure: the entry body,
// the ref, input checks, and which existing ledger entries could already be this charge. The database and HTTP side is
// darkbloomCostLedger.ts and the bank service.
import { DEFAULT_CATEGORY, isBloomCategory, type BloomCategory, type CostEntry } from '../../darkbloomPurchase.ts';

export const bankEntryRef = (txnId: number, rev: number) => `resell:bank:${txnId}${rev > 0 ? `:r${rev}` : ''}`;

export type BankRow = { id: number; postedDate: string; transactedDate: string | null; amountCents: number; description: string; payee: string | null; bloomRev: number };

export type CostInput = { category?: unknown; machineId?: unknown; description?: unknown };
export type CleanInput = { category: BloomCategory; machineId: string | null; description: string };

/** The form's fields checked: a known category, a machine only for hardware, a non-blank description. */
export function cleanCostInput(i: CostInput): { ok: true; input: CleanInput } | { ok: false; error: string } {
  const category = i.category === undefined || i.category === '' ? DEFAULT_CATEGORY : i.category;
  if (!isBloomCategory(category)) return { ok: false, error: 'unknown category' };
  const description = typeof i.description === 'string' ? i.description.trim().slice(0, 1000) : '';
  if (!description) return { ok: false, error: 'a description is required' };
  const machineId = category === 'hardware' && typeof i.machineId === 'string' && i.machineId.trim() ? i.machineId.trim().slice(0, 80) : null;
  return { ok: true, input: { category, machineId, description } };
}

/** The body of POST /v1/accounting/entries for a bank debit. Date and amount are the row's. */
export function buildBankEntry(t: BankRow, i: CleanInput): CostEntry {
  const vendor = (t.payee?.trim() || t.description.trim() || 'Bank charge').slice(0, 120);
  return {
    kind: 'cost', date: t.postedDate, amount_cents: Math.abs(t.amountCents), category: i.category, vendor, note: i.description,
    purpose: 'Darkbloom cost paid from a bank account', business_pct: 100, ref: bankEntryRef(t.id, t.bloomRev),
    ...(i.category === 'hardware' && i.machineId ? { machine_id: i.machineId } : {}),
  };
}

export type LedgerEntry = { id: number; kind?: string; date: string; amount_cents: number; category?: string; vendor?: string | null; note?: string | null; receipt?: string | null };

/** Read the ledger's entry list (GET /v1/accounting/entries answers {entries: [...]}); anything else is no list. */
export function parseEntries(json: unknown): LedgerEntry[] | null {
  const a = json && typeof json === 'object' ? (json as { entries?: unknown }).entries : null;
  if (!Array.isArray(a)) return null;
  return a.flatMap((e): LedgerEntry[] => {
    const x = e as Record<string, unknown> | null;
    if (!x || !Number.isInteger(x.id) || typeof x.date !== 'string' || !Number.isInteger(x.amount_cents)) return [];
    return [{
      id: x.id as number, date: x.date, amount_cents: x.amount_cents as number,
      kind: typeof x.kind === 'string' ? x.kind : undefined, category: typeof x.category === 'string' ? x.category : undefined,
      vendor: typeof x.vendor === 'string' ? x.vendor : null, note: typeof x.note === 'string' ? x.note : null,
      receipt: typeof x.receipt === 'string' ? x.receipt : null,
    }];
  });
}

/**
 * Ledger entries that could already be this charge: a cost with the row's amount and its date (posted or transacted),
 * and not an entry that an order or another bank row already carries (`used`).
 */
export function candidateEntries(entries: readonly LedgerEntry[], t: Pick<BankRow, 'postedDate' | 'transactedDate' | 'amountCents'>, used: ReadonlySet<number>): LedgerEntry[] {
  const dates = new Set([t.postedDate, t.transactedDate].filter((d): d is string => !!d));
  return entries.filter(e => (e.kind === undefined || e.kind === 'cost') && e.amount_cents === Math.abs(t.amountCents) && dates.has(e.date) && !used.has(e.id));
}

export type BankState = { bloomEntryId: number | null; bloomLinked: boolean; bloomReceiptDone: boolean; bloomReceiptFile: string | null };

/** What Undo has to do about the ledger: void an entry the tracker posted; never one it only linked. */
export const undoAction = (s: Pick<BankState, 'bloomEntryId' | 'bloomLinked'>): 'none' | 'void' | 'forget' =>
  s.bloomEntryId == null ? 'none' : s.bloomLinked ? 'forget' : 'void';

/** Whether a posted entry still waits for its receipt. */
export const receiptOwed = (s: BankState): boolean => s.bloomEntryId != null && !s.bloomLinked && !s.bloomReceiptDone && !!s.bloomReceiptFile;

/** The form may open only for a debit on an account in the books, with no order-linked Darkbloom suggestion (that order's entry carries the cost). */
export function formRefusal(t: { amountCents: number; suggestionKind: string | null; suggestionOrderIds: number[]; bloomEntryId: number | null }): string | null {
  if (t.bloomEntryId != null) return 'this row already has a ledger entry; undo it first';
  if (t.suggestionKind === 'darkbloom_cost' && t.suggestionOrderIds.length) {
    return `this charge matches Darkbloom purchase order ${t.suggestionOrderIds.map(o => `#${o}`).join(', ')}: accept that, its ledger entry carries the cost`;
  }
  return null;
}
