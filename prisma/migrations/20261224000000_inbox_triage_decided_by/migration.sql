-- AlterTable
ALTER TABLE "InboxTriage" ADD COLUMN "decidedBy" TEXT;

-- Rows decided before this column existed: a rule match was automatic, anything else a person's choice.
UPDATE "InboxTriage" SET "decidedBy" = CASE WHEN "reason" = 'Matched an ignore rule' THEN 'auto' ELSE 'manual' END WHERE "decision" IS NOT NULL;
