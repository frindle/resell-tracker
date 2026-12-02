-- Inbox triage: who answered (local model or the paid fallback the queue escalated to).
ALTER TABLE "InboxTriage" ADD COLUMN "answeredBy" TEXT;
