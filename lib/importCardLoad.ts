// The card set an import runs against: active cards only (never a retired one), plus the retired store-card records read for the extra their rate held.
import { makeCardPicker } from './importCard.ts';
import { STORE_CARD_RETIRED_IDS, isStoreCardFamily } from './storeCard.ts';
import type { FoldCard } from './storeCardFold.ts';

const SELECT = {
  id: true, last4: true, rewardsRate: true, excludeShippingFromCashback: true,
  rateHistory: { select: { effectiveFrom: true, rewardsRate: true, basePointsPerDollar: true } },
  lastFours: { select: { last4: true } },
} as const;

type Db = { creditCard: { findMany: (args: never) => Promise<unknown[]> } };

export async function loadImportCards(db: unknown, userId: number | null, log: (m: string) => void = () => {}) {
  const d = db as Db;
  const userCards = await d.creditCard.findMany({ where: { userId, retiredAt: null }, select: SELECT } as never) as Parameters<typeof makeCardPicker>[0];
  const retiredCards = await d.creditCard.findMany({ where: { userId, id: { in: STORE_CARD_RETIRED_IDS } }, select: SELECT } as never) as Parameters<typeof makeCardPicker>[0];
  const familyCards = new Map<number, FoldCard>([...userCards, ...retiredCards].filter(c => isStoreCardFamily(c.id)).map(c => [c.id, { ...c, rewardsRate: c.rewardsRate ?? null, rateHistory: c.rateHistory ?? [] }]));
  return { userCards, retiredCards, familyCards, picker: makeCardPicker(userCards, log, retiredCards) };
}
