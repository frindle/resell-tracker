import { reportRouteFailure } from '@/lib/escalationFailures';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { parseClickUrl } from '@/lib/portalPicker';

export async function GET() {
  try {
  const rates = await prisma.portalRate.findMany({ orderBy: [{ merchant: 'asc' }, { portal: 'asc' }] });
  return Response.json(rates);
  } catch (e) {
    reportRouteFailure('app/api/portal-rates/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
  const { merchant, category, portal, rate, clickUrl } = await req.json() as {
    merchant: string; category?: string; portal: string; rate: string; clickUrl?: string;
  };
  if (!merchant?.trim() || !portal?.trim() || !rate?.trim()) {
    return new Response('merchant, portal, and rate are required', { status: 400 });
  }
  const url = clickUrl === undefined ? '' : parseClickUrl(clickUrl);
  if (url === null) return new Response('clickUrl must be an http(s) link', { status: 400 });
  const row = await prisma.portalRate.create({
    data: { merchant: merchant.trim(), category: category?.trim() || '', portal: portal.trim(), rate: rate.trim(), clickUrl: url || null, ratesAt: new Date(), manual: true },
  });
  return Response.json(row, { status: 201 });
  } catch (e) {
    reportRouteFailure('app/api/portal-rates/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
