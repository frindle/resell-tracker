-- AlterTable: every existing row is BuyingGroup's and holds the commission in payoutPrice, so it stays unreliable.
ALTER TABLE "BgDealSnapshot" ADD COLUMN "group" TEXT NOT NULL DEFAULT 'bg';
ALTER TABLE "BgDealSnapshot" ADD COLUMN "commission" REAL;
ALTER TABLE "BgDealSnapshot" ADD COLUMN "reliable" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "BgDealSnapshot_group_dealId_snapshotAt_idx" ON "BgDealSnapshot"("group", "dealId", "snapshotAt");
