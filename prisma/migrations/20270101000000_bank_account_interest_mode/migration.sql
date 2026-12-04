-- Where an account interest rows go on their own: business | personal | ask. NULL = decided from earlier rows and the mapping.
ALTER TABLE "BankAccount" ADD COLUMN "interestMode" TEXT;
