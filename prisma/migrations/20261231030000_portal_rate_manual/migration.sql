-- AlterTable: existing rows stay bulk-refresh rows.
ALTER TABLE "PortalRate" ADD COLUMN "manual" BOOLEAN NOT NULL DEFAULT false;
