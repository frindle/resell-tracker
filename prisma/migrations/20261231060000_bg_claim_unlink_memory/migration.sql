ALTER TABLE "GroupClaim" ADD COLUMN "unlinkedOrders" TEXT;
ALTER TABLE "GroupClaim" ADD COLUMN "setsOrderClaimId" BOOLEAN NOT NULL DEFAULT false;
