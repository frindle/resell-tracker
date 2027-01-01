-- AlterTable
ALTER TABLE "BudgetEdit" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;

-- Charges the user already sorted by hand, here or in the budget they imported, count as reviewed.
INSERT INTO "BudgetEdit" ("txnId", "userId", "reviewed")
SELECT DISTINCT "txnId", "userId", true FROM "BudgetTxn" WHERE "source" IN ('user', 'origin')
ON CONFLICT ("txnId") DO UPDATE SET "reviewed" = true;
