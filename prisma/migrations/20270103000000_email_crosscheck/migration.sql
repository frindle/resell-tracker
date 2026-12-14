-- CreateTable
CREATE TABLE "EmailCrossCheck" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "messageId" TEXT NOT NULL,
    "fromDomain" TEXT NOT NULL DEFAULT '',
    "subject" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "jobId" TEXT,
    "error" TEXT,
    "snapshot" TEXT NOT NULL,
    "extraction" TEXT,
    "fields" TEXT,
    "verdict" TEXT,
    "model" TEXT,
    "answeredBy" TEXT,
    "latencyMs" INTEGER,
    "submittedAt" DATETIME,
    "escalatedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "EmailCrossCheck_messageId_key" ON "EmailCrossCheck"("messageId");

-- CreateIndex
CREATE INDEX "EmailCrossCheck_status_createdAt_idx" ON "EmailCrossCheck"("status", "createdAt");

-- CreateIndex
CREATE INDEX "EmailCrossCheck_verdict_escalatedAt_idx" ON "EmailCrossCheck"("verdict", "escalatedAt");
