-- CreateTable
CREATE TABLE "BooksSourceMark" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" INTEGER NOT NULL,
    "mark" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "BooksBackup" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "userId" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fingerprint" TEXT NOT NULL,
    "payload" TEXT NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "BooksSourceMark_userId_kind_refId_key" ON "BooksSourceMark"("userId", "kind", "refId");

-- CreateIndex
CREATE INDEX "BooksBackup_userId_idx" ON "BooksBackup"("userId");

-- A backup is a record: the database itself refuses a change or a delete.
CREATE TRIGGER "BooksBackup_no_update" BEFORE UPDATE ON "BooksBackup" BEGIN SELECT RAISE(ABORT, 'a books backup cannot be changed'); END;
CREATE TRIGGER "BooksBackup_no_delete" BEFORE DELETE ON "BooksBackup" BEGIN SELECT RAISE(ABORT, 'a books backup cannot be deleted'); END;
