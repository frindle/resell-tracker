-- Additive only: the Card Center rate in effect when a card was sold, and where it came from
-- ('reservation' | 'history' | 'current' | 'manual'; NULL source with a rate = unknown, never overwritten).
ALTER TABLE "GiftCard" ADD COLUMN "ccRate" REAL;
ALTER TABLE "GiftCard" ADD COLUMN "ccRateSource" TEXT;
