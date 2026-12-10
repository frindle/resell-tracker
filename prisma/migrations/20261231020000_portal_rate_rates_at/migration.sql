-- AlterTable
ALTER TABLE "PortalRate" ADD COLUMN "ratesAt" DATETIME;

-- Existing rows: the best known read time is their last update.
UPDATE "PortalRate" SET "ratesAt" = "updatedAt";
