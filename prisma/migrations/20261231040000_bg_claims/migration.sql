-- AlterTable: every new column is nullable, existing rows are untouched.
ALTER TABLE "Order" ADD COLUMN "bgClaimId" TEXT;
ALTER TABLE "Order" ADD COLUMN "bgClaimPaidAmount" REAL;
ALTER TABLE "Order" ADD COLUMN "bgClaimPaidAt" TEXT;
CREATE INDEX "Order_bgClaimId_idx" ON "Order"("bgClaimId");

ALTER TABLE "GroupPayment" ADD COLUMN "payType" TEXT;
ALTER TABLE "GroupPayment" ADD COLUMN "rawJson" TEXT;

-- CreateTable
CREATE TABLE "GroupClaim" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "paymentId" TEXT NOT NULL,
    "claimId" TEXT,
    "payType" TEXT,
    "amountCents" INTEGER NOT NULL,
    "paidDate" TEXT NOT NULL,
    "orderId" INTEGER,
    "status" TEXT NOT NULL,
    "via" TEXT,
    "candidates" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "GroupClaim_userId_paymentId_key" ON "GroupClaim"("userId", "paymentId");
CREATE INDEX "GroupClaim_userId_status_idx" ON "GroupClaim"("userId", "status");
CREATE INDEX "GroupClaim_orderId_idx" ON "GroupClaim"("orderId");
