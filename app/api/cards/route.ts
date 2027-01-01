import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';
import { closedCards, listPickerCards } from '@/lib/cardPickers';
import { setCurrentRate } from '@/lib/cardRateStore';
import { cardSpends } from '@/lib/cardSpendDb';

export async function GET(req: Request) {
  try {
  const userId = await getSessionUserId();
  if (new URL(req.url).searchParams.has('closed')) return Response.json(await closedCards(userId));
  // An order still on a retired card keeps it in its own picker (?include=<card id>), shown as retired.
  const keep = parseInt(new URL(req.url).searchParams.get('include') ?? '');
  const cards = await listPickerCards(userId, keep);

  const spends = await cardSpends(userId ?? -1, cards);
  const result = cards.map(c => {
    const s = spends.get(c.id)!;
    return { ...c, currentSpend: s.dollars, yearLimit: s.limit, overSince: s.overSince };
  });
  return Response.json(result);
  } catch (e) {
    reportRouteFailure('app/api/cards/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
  const userId = await getSessionUserId();
  const body = await req.json();
  const rate = body.rewardsRate !== '' && body.rewardsRate != null ? parseFloat(body.rewardsRate) : null;
  const base = body.basePointsPerDollar !== '' && body.basePointsPerDollar != null ? parseFloat(body.basePointsPerDollar) : null;
  
  // Create the card first
  const card = await prisma.creditCard.create({
    data: {
      userId: userId ?? null,
      name: body.name,
      last4: typeof body.last4 === 'string' && /^\d{4}$/.test(body.last4) ? body.last4 : null,
      milesProgram: body.milesProgram || null,
      rewardsRate: rate,
      excludeShippingFromCashback: !!body.excludeShippingFromCashback,
      basePointsPerDollar: base,
      spendYearType: body.spendYearType || 'calendar',
      spendYearResetMMDD: body.spendYearType === 'cardmember' ? (body.spendYearResetMMDD || null) : null,
    },
  });
  
  await setCurrentRate(card.id, rate, base);

  // If additional last-4s are provided, create them
  if (Array.isArray(body.additionalLastFours)) {
    const validLastFours = body.additionalLastFours.filter((last4: string) => typeof last4 === 'string' && /^\d{4}$/.test(last4));
    if (validLastFours.length > 0) {
      await prisma.creditCardLastFour.createMany({
        data: validLastFours.map((last4: string) => ({
          cardId: card.id,
          last4
        }))
      });
    }
  }

  // Re-fetch the card with all relations for response
  const fullCard = await prisma.creditCard.findUnique({
    where: { id: card.id },
    include: { 
      merchantRates: { orderBy: { merchant: 'asc' } },
      rateHistory: { orderBy: { effectiveFrom: 'desc' } },
      lastFours: true
    },
  });
  
  return Response.json(fullCard, { status: 201 });
  } catch (e) {
    reportRouteFailure('app/api/cards/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
