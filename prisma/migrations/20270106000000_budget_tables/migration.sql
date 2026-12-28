-- CreateTable
CREATE TABLE "BudgetCategory" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "groupName" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "rolloverFrom" TEXT,
    "aliases" TEXT NOT NULL DEFAULT '[]',
    "archivedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "BudgetLimit" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "categoryId" INTEGER NOT NULL,
    "month" TEXT NOT NULL DEFAULT '',
    "limitCents" INTEGER NOT NULL,
    CONSTRAINT "BudgetLimit_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BudgetTxn" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "txnId" INTEGER NOT NULL,
    "categoryId" INTEGER NOT NULL,
    "amountCents" INTEGER,
    "source" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BudgetTxn_txnId_fkey" FOREIGN KEY ("txnId") REFERENCES "BankTransaction" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BudgetTxn_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BudgetStoreRule" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "categoryId" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "hits" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "BudgetStoreRule_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "BudgetCategory" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "BudgetBill" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "label" TEXT,
    "amountCents" INTEGER,
    "cadence" TEXT,
    "nextDate" TEXT,
    "categoryId" INTEGER
);

-- CreateTable
CREATE TABLE "BudgetGoal" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "targetCents" INTEGER NOT NULL,
    "bankAccountId" INTEGER,
    "manualCents" INTEGER NOT NULL DEFAULT 0,
    "dueDate" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE INDEX "BudgetCategory_userId_idx" ON "BudgetCategory"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "BudgetCategory_userId_name_key" ON "BudgetCategory"("userId", "name");

-- CreateIndex
CREATE INDEX "BudgetLimit_userId_idx" ON "BudgetLimit"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "BudgetLimit_categoryId_month_key" ON "BudgetLimit"("categoryId", "month");

-- CreateIndex
CREATE INDEX "BudgetTxn_userId_categoryId_idx" ON "BudgetTxn"("userId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "BudgetTxn_txnId_categoryId_key" ON "BudgetTxn"("txnId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "BudgetStoreRule_userId_key_key" ON "BudgetStoreRule"("userId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "BudgetBill_userId_key_key" ON "BudgetBill"("userId", "key");

-- CreateIndex
CREATE INDEX "BudgetGoal_userId_idx" ON "BudgetGoal"("userId");
