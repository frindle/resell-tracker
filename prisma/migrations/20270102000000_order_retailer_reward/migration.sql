-- A retailer promo credit on the order, in dollars (Amazon "Gift Card Reward"). NULL = none.
ALTER TABLE "Order" ADD COLUMN "retailerReward" REAL;
