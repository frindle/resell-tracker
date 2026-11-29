// Database and HTTP side of lib/books/bank/darkbloomCost.ts: look for entries that could already be a bank row's charge,
// post the entry and its receipt, void it again, retry a receipt. The bank row holds the state (bloomEntryId, bloomRev,
// bloomLinked, bloomReceiptFile, bloomReceiptDone, bloomNote), so a retry from the timer, a click or a restart can run any
// step again without posting twice: the ref is fixed per row and revision, a duplicate ref gives back the same entry, and
// a voided ref is renamed by the ledger. The token never leaves darkbloomPurchaseService's call().
import { prisma } from '@/lib/db';
import { randomUUID } from 'node:crypto';
import {
  call, diskFiles, entryId, envDeps, sendReceipt, voidEntry, type Deps,
} from '@/lib/darkbloomPurchaseService';
import { checkReceiptBytes } from '@/lib/darkbloomReceipt';
import { candidateEntries, parseEntries, receiptOwed, type BankRow, type LedgerEntry } from '@/lib/books/bank/darkbloomCost';
import type { CostEntry } from '@/lib/darkbloomPurchase';

export type Candidates = { listing: 'ok' | 'unconfigured' | 'unavailable'; entries: LedgerEntry[] };

/** Ledger entry ids an order or a bank row already carries. */
async function usedEntryIds(): Promise<Set<number>> {
  const [o, b] = await Promise.all([
    prisma.order.findMany({ where: { bloomEntryId: { not: null } }, select: { bloomEntryId: true } }),
    prisma.bankTransaction.findMany({ where: { bloomEntryId: { not: null } }, select: { bloomEntryId: true } }),
  ]);
  return new Set([...o, ...b].map(r => r.bloomEntryId!));
}

/**
 * The existing ledger entries with this row's amount and date. GET /v1/accounting/entries lists them, but a scoped API key
 * (blk_...) may not call it (403): then the answer is "unavailable" and only the ref guards against a double entry.
 */
export async function findCandidates(t: BankRow, d: Deps = envDeps()): Promise<Candidates> {
  if (!d.url || !d.token) return { listing: 'unconfigured', entries: [] };
  let r: { status: number; json: unknown };
  try { r = await call(d, '/v1/accounting/entries', 'GET'); } catch { return { listing: 'unavailable', entries: [] }; }
  const all = r.status >= 200 && r.status < 300 ? parseEntries(r.json) : null;
  if (!all) return { listing: 'unavailable', entries: [] };
  return { listing: 'ok', entries: candidateEntries(all, t, await usedEntryIds()) };
}

export type PostResult = { ok: true; id: number } | { ok: false; status: 502 | 503; error: string };

/** POST the entry. A duplicate ref answers 200 with the entry that is already there. */
export async function postEntry(entry: CostEntry, d: Deps = envDeps()): Promise<PostResult> {
  if (!d.url || !d.token) return { ok: false, status: 503, error: 'set the bloom-ledger address and key first' };
  let r: { status: number; json: unknown };
  try { r = await call(d, '/v1/accounting/entries', 'POST', entry); } catch (e) { return { ok: false, status: 502, error: `the ledger did not answer (${e instanceof Error ? e.name : 'error'})` }; }
  if (r.status === 401) return { ok: false, status: 502, error: 'the ledger refused the key (missing or revoked)' };
  const id = entryId(r.json);
  if (r.status < 200 || r.status >= 300 || id == null) return { ok: false, status: 502, error: `the ledger answered ${r.status}` };
  return { ok: true, id };
}

const CLEAR = { bloomEntryId: null, bloomLinked: false, bloomReceiptFile: null, bloomReceiptDone: false, bloomNote: null } as const;

/**
 * Undo's ledger half. An entry the tracker posted is voided (a 404 or 409 means it is already gone) and the row's ref
 * moves on, so a later post has a fresh one. An entry it only linked is forgotten, never voided. A failed void leaves
 * the row as it was: the caller refuses the undo and the user presses it again.
 */
export async function releaseEntry(txnId: number, d: Deps = envDeps()): Promise<{ ok: true } | { ok: false; status: 502 | 503; error: string }> {
  const t = await prisma.bankTransaction.findUnique({ where: { id: txnId }, select: { bloomEntryId: true, bloomLinked: true } });
  if (!t || t.bloomEntryId == null) return { ok: true };
  if (t.bloomLinked) { await prisma.bankTransaction.update({ where: { id: txnId }, data: CLEAR }); return { ok: true }; }
  if (!d.url || !d.token) return { ok: false, status: 503, error: 'set the bloom-ledger address and key to void the ledger entry' };
  let v: Awaited<ReturnType<typeof voidEntry>>;
  try { v = await voidEntry(d, t.bloomEntryId); } catch { v = 'error'; }
  if (v !== 'ok') return { ok: false, status: 502, error: v === 'auth' ? 'the ledger refused the key; the entry is not voided' : 'could not void the ledger entry; try Undo again' };
  await prisma.bankTransaction.update({ where: { id: txnId }, data: { ...CLEAR, bloomRev: { increment: 1 } } });
  return { ok: true };
}

/** Store the receipt file the user attached. Its type is read from its bytes; the name is ours. */
export async function storeReceipt(txnId: number, bytes: Buffer, d: Deps = envDeps()): Promise<{ ok: true; rel: string } | { ok: false; error: string }> {
  const c = checkReceiptBytes(bytes);
  if (!c.ok) return c;
  const rel = `bank-receipts/${txnId}/${randomUUID()}${c.ext}`;
  await (d.files ?? diskFiles).write(rel, bytes);
  return { ok: true, rel };
}

/** Upload the stored receipt to the row's entry, once. A failure is a note on the row; the entry is never touched. */
export async function uploadBankReceipt(txnId: number, d: Deps = envDeps()): Promise<boolean> {
  const t = await prisma.bankTransaction.findUnique({ where: { id: txnId }, select: { bloomEntryId: true, bloomLinked: true, bloomReceiptFile: true, bloomReceiptDone: true } });
  if (!t || !receiptOwed(t)) return !!t && t.bloomReceiptDone;
  const note = (bloomNote: string | null) => prisma.bankTransaction.update({ where: { id: txnId }, data: { bloomNote } });
  if (!d.url || !d.token) { await note('receipt: set the bloom-ledger address and key'); return false; }
  const bytes = await (d.files ?? diskFiles).read(t.bloomReceiptFile!);
  const c = bytes ? checkReceiptBytes(bytes) : null;
  if (!bytes || !c || !c.ok) { await note('receipt: the stored file is missing or not usable'); return false; }
  const r = await sendReceipt(d, t.bloomEntryId!, bytes, c.mime);
  if (r !== 'ok') { await note(r); return false; }
  await prisma.bankTransaction.update({ where: { id: txnId }, data: { bloomReceiptDone: true, bloomNote: null } });
  return true;
}

/** Timer pass: every posted entry still waiting for its receipt. */
export async function retryBankReceipts(d: Deps = envDeps()): Promise<{ tried: number }> {
  const rows = await prisma.bankTransaction.findMany({
    where: { bloomEntryId: { not: null }, bloomLinked: false, bloomReceiptDone: false, bloomReceiptFile: { not: null } }, select: { id: true }, take: 100,
  });
  let tried = 0;
  for (const r of rows) {
    try { if (!(await uploadBankReceipt(r.id, d))) tried++; } catch (e) { console.error('[darkbloom] bank receipt retry failed:', String(e).slice(0, 120)); }
  }
  return { tried };
}
