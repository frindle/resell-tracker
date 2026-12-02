-- AlterTable
ALTER TABLE "InboxTriage" ADD COLUMN "escalatedAt" DATETIME;

-- Rows queued for a parser before this column existed are reported on the next triage run (when escalation is configured).
