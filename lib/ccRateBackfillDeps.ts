// Real dependencies (DB, Card Center) for lib/ccRateBackfill.ts, kept apart so
// the logic can be unit-tested without prisma.
import { prisma, getSetting } from '@/lib/db';
import { ccApiFetch, ccJson } from '@/lib/cardcenter';
import { fetchRateHistory } from '@/lib/ccRateHistory';
import type { RateBackfillDeps } from './ccRateBackfill.ts';

export const rateBackfillDeps: RateBackfillDeps = {
  listCards: userId => prisma.giftCard.findMany({
    where: { ccSubmittedAt: { not: null }, order: { userId } },
    select: { id: true, merchant: true, value: true, ccSubmittedAt: true, ccRate: true, ccRateSource: true },
    orderBy: { id: 'asc' },
  }),
  async getAuth(userId) {
    const [email, password] = await Promise.all([getSetting(userId, 'cc_email'), getSetting(userId, 'cc_password')]);
    return email?.value && password?.value ? { userId, email: email.value, password: password.value } : null;
  },
  // Brand ids come from the current buy-order list (the same call the Rates page makes).
  async brandIds(auth) {
    const res = await ccApiFetch(auth.userId, auth.email, auth.password, '/Api/BuyOrders/v2?organization=&brand=&date=&pageSize=0');
    if (!res.ok) throw new Error(`brands ${res.status}`);
    const data = await ccJson<{ items?: Array<{ brand?: { id?: number; name?: string } }> }>(res, 'BuyOrders');
    const map = new Map<string, number>();
    for (const it of data.items ?? []) {
      const n = it.brand?.name?.trim().replace(/\s+/g, ' ').toLowerCase();
      if (n && typeof it.brand?.id === 'number') map.set(n, it.brand.id);
    }
    return map;
  },
  fetchHistory: (auth, brandId, window) => fetchRateHistory(auth, brandId, window),
  async applyRate(cardId, rate) {
    // The where clause is the hand-entered guard, checked by the database at write time.
    const r = await prisma.giftCard.updateMany({
      where: { id: cardId, OR: [{ ccRate: null }, { ccRateSource: 'current' }] },
      data: { ccRate: rate, ccRateSource: 'history' },
    });
    return r.count === 1;
  },
};
