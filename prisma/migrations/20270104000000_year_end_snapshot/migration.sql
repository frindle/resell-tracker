-- CreateTable
CREATE TABLE "YearEndSnapshot" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "asOf" TEXT NOT NULL,
    "takenAt" DATETIME NOT NULL,
    "trigger" TEXT NOT NULL,
    "slot" TEXT,
    "payload" TEXT NOT NULL,
    "hash" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "YearEndSnapshotItem" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "snapshotId" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "date" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "YearEndSnapshot_userId_slot_key" ON "YearEndSnapshot"("userId", "slot");

-- CreateIndex
CREATE INDEX "YearEndSnapshot_userId_asOf_idx" ON "YearEndSnapshot"("userId", "asOf");

-- CreateIndex
CREATE INDEX "YearEndSnapshotItem_userId_snapshotId_idx" ON "YearEndSnapshotItem"("userId", "snapshotId");

-- The record is frozen: the database itself refuses a change or a delete.
CREATE TRIGGER "YearEndSnapshot_no_update" BEFORE UPDATE ON "YearEndSnapshot" BEGIN SELECT RAISE(ABORT, 'a year-end snapshot cannot be changed'); END;
CREATE TRIGGER "YearEndSnapshot_no_delete" BEFORE DELETE ON "YearEndSnapshot" BEGIN SELECT RAISE(ABORT, 'a year-end snapshot cannot be deleted'); END;
CREATE TRIGGER "YearEndSnapshotItem_no_update" BEFORE UPDATE ON "YearEndSnapshotItem" BEGIN SELECT RAISE(ABORT, 'a year-end snapshot entry cannot be changed'); END;
CREATE TRIGGER "YearEndSnapshotItem_no_delete" BEFORE DELETE ON "YearEndSnapshotItem" BEGIN SELECT RAISE(ABORT, 'a year-end snapshot entry cannot be deleted'); END;
