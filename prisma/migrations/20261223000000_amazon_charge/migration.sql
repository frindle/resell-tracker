-- CreateTable
CREATE TABLE "AmazonCharge" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "chargedAt" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "cardLast4" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'extension-page',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "AmazonCharge_userId_chargedAt_idx" ON "AmazonCharge"("userId", "chargedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AmazonCharge_userId_orderNumber_chargedAt_amountCents_cardLast4_status_key" ON "AmazonCharge"("userId", "orderNumber", "chargedAt", "amountCents", "cardLast4", "status");
