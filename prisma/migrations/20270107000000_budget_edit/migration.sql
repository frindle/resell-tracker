-- CreateTable
CREATE TABLE "BudgetEdit" (
    "txnId" INTEGER NOT NULL PRIMARY KEY,
    "userId" INTEGER NOT NULL,
    "note" TEXT,
    "date" TEXT,
    "half" BOOLEAN,
    "reviewed" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "BudgetEdit_txnId_fkey" FOREIGN KEY ("txnId") REFERENCES "BankTransaction" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "BudgetEdit_userId_idx" ON "BudgetEdit"("userId");
