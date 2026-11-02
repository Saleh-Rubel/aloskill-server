/*
  Warnings:

  - A unique constraint covering the columns `[checkoutKey]` on the table `orders` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'NO_PAYMENT_REQUIRED';

-- AlterEnum
ALTER TYPE "PaymentProviders" ADD VALUE 'NO_PAYMENT_REQUIRED';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "checkoutFingerprint" TEXT,
ADD COLUMN     "checkoutKey" TEXT,
ADD COLUMN     "checkoutResult" JSONB;

-- CreateIndex
CREATE UNIQUE INDEX "orders_checkoutKey_key" ON "orders"("checkoutKey");
