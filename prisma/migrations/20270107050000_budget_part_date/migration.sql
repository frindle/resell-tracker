-- A part of a split can count on another day than the charge.
ALTER TABLE "BudgetTxn" ADD COLUMN "date" TEXT;
