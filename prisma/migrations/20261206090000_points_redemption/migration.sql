-- AlterTable
ALTER TABLE "coupons" ADD COLUMN     "ownerUserId" TEXT;

-- AlterTable
ALTER TABLE "gamification_settings" ADD COLUMN     "minRedeemPoints" INTEGER NOT NULL DEFAULT 500,
ADD COLUMN     "pointsPerTaka" INTEGER NOT NULL DEFAULT 10,
ADD COLUMN     "redeemEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "redeemValidDays" INTEGER NOT NULL DEFAULT 30;

-- CreateIndex
CREATE INDEX "coupons_ownerUserId_idx" ON "coupons"("ownerUserId");

