import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getSessionUserId } from '@/lib/auth';
import { getDeals, type BGDeal } from '@/lib/buyinggroup';
import { recordBgDeals } from '@/lib/dealPriceHistoryDb';
import { NextRequest } from 'next/server';

export async function GET(req: NextRequest) {
  const userId = await getSessionUserId();
  if (!await isBgConfigured(userId ?? null)) return new Response('BuyingGroup not configured', { status: 400 });

  const { searchParams } = new URL(req.url);
  const page = parseInt(searchParams.get('page') ?? '1');
  const pageSize = parseInt(searchParams.get('page_size') ?? '60');
  const dataType = (searchParams.get('data_type') ?? 'active') as 'on_sale_now' | 'below_cost' | 'all' | 'active';
  const title = searchParams.get('title') ?? '';

  try {
    const token = await getBgAccessToken(userId ?? null);
    const data = await getDeals(token, { page, pageSize, dataType, title });
    const deals: BGDeal[] = Array.isArray(data) ? data : ((data as { results?: BGDeal[] }).results ?? []);

    // Price history, in the background: never blocks the response.
    recordBgDeals(deals).catch(e => console.warn('[deal-prices] not saved:', String(e).slice(0, 120)));

    return Response.json(data);
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
}
