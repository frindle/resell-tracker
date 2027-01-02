-- CreateTable
CREATE TABLE "CcPlannedSubmission" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "orderId" INTEGER,
    "reservationId" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "rate" REAL,
    "brand" TEXT NOT NULL,
    "value" REAL NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'unlinked',
    "source" TEXT NOT NULL DEFAULT 'auto',
    "reason" TEXT,
    "alerted" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "submittedAt" DATETIME
);

-- CreateTable
CREATE TABLE "CcPlannedCard" (
    "cardId" INTEGER NOT NULL PRIMARY KEY,
    "plannedId" INTEGER NOT NULL,
    CONSTRAINT "CcPlannedCard_plannedId_fkey" FOREIGN KEY ("plannedId") REFERENCES "CcPlannedSubmission" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "CcPlannedSubmission_reservationId_key" ON "CcPlannedSubmission"("reservationId");

-- CreateIndex
CREATE INDEX "CcPlannedSubmission_userId_status_idx" ON "CcPlannedSubmission"("userId", "status");

-- CreateIndex
CREATE INDEX "CcPlannedCard_plannedId_idx" ON "CcPlannedCard"("plannedId");
