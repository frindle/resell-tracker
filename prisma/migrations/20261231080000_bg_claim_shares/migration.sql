-- CreateTable
CREATE TABLE "GroupClaimShare" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "claimId" INTEGER NOT NULL,
    "orderId" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    CONSTRAINT "GroupClaimShare_claimId_fkey" FOREIGN KEY ("claimId") REFERENCES "GroupClaim" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "GroupClaimShare_claimId_orderId_key" ON "GroupClaimShare"("claimId", "orderId");
CREATE INDEX "GroupClaimShare_orderId_idx" ON "GroupClaimShare"("orderId");
