import { NextRequest } from 'next/server';
import { withBooks } from '@/lib/books/api';
import { prisma, getSetting } from '@/lib/db';
import { recordPaymentsPage, PAYMENTS_STATUS_SETTING } from '@/lib/amazonPaymentsCapture';
import { MAX_HTML_BYTES } from '@/lib/amazonCaptureServer';

export const dynamic = 'force-dynamic';

/** The stored Your Payments status (last capture time, reason, rows) and how many charge rows are stored. */
export async function GET() {
  return withBooks(async userId => {
    let status: unknown = null;
    try { status = JSON.parse((await getSetting(userId, PAYMENTS_STATUS_SETTING))?.value ?? 'null'); } catch { /* none */ }
    return Response.json({ status, stored: await prisma.amazonCharge.count({ where: { userId } }) });
  });
}

/** The owner pastes (or uploads) the Your Payments page: `{ text }`. Pages add up; the unique key drops repeated rows. */
export async function POST(req: NextRequest) {
  return withBooks(async userId => {
    const b = await req.json().catch(() => null) as { text?: unknown } | null;
    if (typeof b?.text !== 'string' || !b.text.trim()) return Response.json({ error: 'text required' }, { status: 400 });
    if (b.text.length > MAX_HTML_BYTES) return Response.json({ error: 'page too large' }, { status: 413 });
    return Response.json({ ok: true, result: await recordPaymentsPage(userId, b.text) });
  });
}
