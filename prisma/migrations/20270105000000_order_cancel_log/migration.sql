-- CreateTable
CREATE TABLE "OrderCancel" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "orderId" INTEGER NOT NULL,
    "platform" TEXT NOT NULL,
    "item" TEXT,
    "units" INTEGER,
    "by" TEXT NOT NULL DEFAULT 'unknown',
    "source" TEXT NOT NULL,
    "cancelledAt" DATETIME NOT NULL,
    "released" TEXT NOT NULL DEFAULT '[]',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderCancel_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "OrderCancel_userId_cancelledAt_idx" ON "OrderCancel"("userId", "cancelledAt");

-- CreateIndex
CREATE INDEX "OrderCancel_orderId_idx" ON "OrderCancel"("orderId");
