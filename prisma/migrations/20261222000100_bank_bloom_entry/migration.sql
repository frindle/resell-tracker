-- AlterTable
ALTER TABLE "BankTransaction" ADD COLUMN "bloomEntryId" INTEGER;
ALTER TABLE "BankTransaction" ADD COLUMN "bloomRev" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "BankTransaction" ADD COLUMN "bloomLinked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BankTransaction" ADD COLUMN "bloomReceiptFile" TEXT;
ALTER TABLE "BankTransaction" ADD COLUMN "bloomReceiptDone" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BankTransaction" ADD COLUMN "bloomNote" TEXT;
