-- BuyingGroup tiered payouts: when the user was told a delivery that earned a faster tier is still unpaid (lib/bgPriorityWatch.ts).
ALTER TABLE "BuyingGroupCommitment" ADD COLUMN "payoutLateAt" DATETIME;
