-- Three new tables only; no existing table is touched.
-- CreateTable
CREATE TABLE "MoneyAlertItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "itemKey" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "amountCents" INTEGER,
    "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "toldAt" DATETIME,
    "toldVia" TEXT,
    "urgentToldAt" DATETIME,
    "closedAs" TEXT,
    "closedAt" DATETIME,
    "closedAmountCents" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AlertChannel" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "channel" TEXT NOT NULL,
    "lastSuccessAt" DATETIME,
    "lastFailureAt" DATETIME,
    "failingSince" DATETIME,
    "lastError" TEXT,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AlertCheck" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "lastRunAt" DATETIME,
    "lastOkAt" DATETIME,
    "lastError" TEXT,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "MoneyAlertItem_userId_itemKey_key" ON "MoneyAlertItem"("userId", "itemKey");

-- CreateIndex
CREATE UNIQUE INDEX "AlertChannel_userId_channel_key" ON "AlertChannel"("userId", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "AlertCheck_userId_name_key" ON "AlertCheck"("userId", "name");

