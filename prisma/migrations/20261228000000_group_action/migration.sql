-- CreateTable
CREATE TABLE "GroupAction" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "group" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "orderId" INTEGER,
    "reservationId" INTEGER,
    "commitmentId" TEXT,
    "source" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "status" INTEGER,
    "summary" TEXT NOT NULL,
    "detail" TEXT
);

-- CreateIndex
CREATE INDEX "GroupAction_userId_orderId_at_idx" ON "GroupAction"("userId", "orderId", "at");

-- CreateIndex
CREATE INDEX "GroupAction_userId_at_idx" ON "GroupAction"("userId", "at");
