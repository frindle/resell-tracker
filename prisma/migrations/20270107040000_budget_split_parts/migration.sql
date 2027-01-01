-- Two parts of a split can be in the same category, and a part can be hidden.
DROP INDEX "BudgetTxn_txnId_categoryId_key";
ALTER TABLE "BudgetTxn" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "BudgetTxn_txnId_idx" ON "BudgetTxn"("txnId");
