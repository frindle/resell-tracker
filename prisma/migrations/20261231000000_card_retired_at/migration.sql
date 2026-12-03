-- A retired card stays in the DB for history but is left out of pickers and matching.
ALTER TABLE "CreditCard" ADD COLUMN "retiredAt" DATETIME;
