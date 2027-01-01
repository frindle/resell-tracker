import { reportRouteFailure } from '@/lib/escalationFailures';
import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { NextRequest } from 'next/server';
import { listPickerCards } from '@/lib/cardPickers';
import { setCurrentRate } from '@/lib/cardRateStore';
import { laDay } from '@/lib/books/dates';
import { spendDay, spendPeriodStart } from '@/lib/cardSpend';

export async function GET(req: Request) {
  try {
  const userId = await getSessionUserId();
  // An order still on a retired card keeps it in its own picker (?include=<card id>), shown as retired.
  const keep = parseInt(new URL(req.url).searchParams.get('include') ?? '');
  const cards = await listPickerCards(userId, keep);

  const today = laDay(new Date());
  const starts = new Map(cards.map(c => [c.id, spendPeriodStart(c, today)]));
  // An order can be charged well after it was placed, so look a year further back than the oldest period.
  const from = new Date(`${[...starts.values()].reduce((a, b) => (a < b ? a : b), today)}T00:00:00Z`);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  const [orders, charges] = await Promise.all([
    prisma.order.findMany({
      where: { cardId: { in: cards.map(c => c.id) }, orderDate: { gte: from }, lost: false, cancelled: false },
      select: { id: true, cardId: true, cost: true, shippingCost: true, insuranceCost: true, orderDate: true, shippedAt: true, trackingNumbers: true, expectedDeliveryEnd: true },
    }),
    prisma.bankMatch.findMany({ where: { userId: userId ?? -1, kind: 'order_charge' }, select: { refId: true, txn: { select: { postedDate: true, transactedDate: true } } } }),
  ]);
  const chargedOn = new Map<number, string>();
  for (const { refId, txn } of charges) {
    const day = txn.transactedDate ?? txn.postedDate;
    if (day < (chargedOn.get(refId) ?? '9999')) chargedOn.set(refId, day);
  }
  const spendMap: Record<number, number> = {};
  for (const o of orders) {
    if (spendDay(o, chargedOn.get(o.id), today) < starts.get(o.cardId!)!) continue;
    spendMap[o.cardId!] = (spendMap[o.cardId!] ?? 0) + (o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0);
  }

  const result = cards.map(c => ({ ...c, currentSpend: spendMap[c.id] ?? 0 }));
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
