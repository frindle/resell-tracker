import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { HttpError } from '@/lib/books/bank/service';
import { buildYearView, saveAnswer } from '@/lib/books/taxYear/service';
import { salesTaxCsv } from '@/lib/books/taxYear/salesTax';
import { inventoryCsv, scheduleCCsv } from '@/lib/books/reportExports';
import { decimalCents } from '@/lib/books/money';
import { toCsv } from '@/lib/books/csv';

// The 2026 view. Computed in memory each time; the live books are not read for a figure and never written. Works with the books off.
const file = (body: string, name: string) => new Response(body, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' } });
const FILES = ['schedule-c-resell', 'schedule-c-darkbloom', 'inventory', 'unexplained', 'sales-tax', 'accountant', 'journal'];
const SHOWN = 500;

export async function GET(req: NextRequest) {
  return withBooks(async userId => {
    const want = req.nextUrl.searchParams.get('file');
    if (want && !FILES.includes(want)) return Response.json({ error: 'unknown file' }, { status: 400 });
    const { lines, ...v } = await buildYearView(userId);
    const y = v.year;
    switch (want) {
      case 'schedule-c-resell': return file(scheduleCCsv(v.resell), `${y}-schedule-c-resell.csv`);
      case 'schedule-c-darkbloom': return file(scheduleCCsv(v.darkbloom), `${y}-schedule-c-darkbloom.csv`);
      case 'inventory': return file(inventoryCsv(v.inventory, new Map(v.inventory.lots.flatMap(l => (l.orderId != null ? [[l.orderId, l.label] as const] : [])))), `${y}-inventory.csv`);
      case 'unexplained': return file(toCsv(['Date', 'Account', 'Description', 'Amount', 'Why it is here'], v.unexplained.map(r => [r.postedDate, r.accountName, r.description, decimalCents(r.amountCents), r.reason])), `${y}-unexplained-bank-rows.csv`);
      case 'sales-tax': return file(salesTaxCsv(v.salesTax), `${y}-sales-tax-paid.csv`);
      case 'accountant': return file(toCsv(['Topic', 'What the books show', 'Question'], [...v.accountant.map(a => [a.topic, a.fact, a.ask]), ...v.questions.map(q => ['Still open', q.label, q.detail])]), `${y}-ask-your-accountant.csv`);
      case 'journal': return file(toCsv(['Entry', 'Date', 'Source', 'Memo', 'Code', 'Account', 'Order', 'Debit +, credit -'], lines.map(l => [l.entryId, l.date, l.source, l.entryMemo, l.code, l.accountName, l.orderId, decimalCents(l.amountCents)])), `${y}-journal.csv`);
    }
    return Response.json({
      ...v, unexplainedCount: v.unexplained.length, unexplainedCents: v.unexplained.reduce((s, r) => s + Math.abs(r.amountCents), 0), unexplained: v.unexplained.slice(0, SHOWN),
      ties: v.ties.map(t => ({ ...t, count: t.differences.length, differences: t.differences.slice(0, 100) })),
    });
  }, { allowDisabled: true });
}

/** Body { startCents, untrackedLeftCents }: what was in stock on January 1. null = not answered. Kept as a setting, never posted. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => ({}));
    try { return Response.json(await saveAnswer(userId, b ?? {})); }
    catch (e) { if (e instanceof HttpError) return Response.json({ error: e.message }, { status: e.status }); throw e; }
  }, { allowDisabled: true });
}
