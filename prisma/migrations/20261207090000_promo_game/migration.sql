-- AlterTable
ALTER TABLE "coupons" ADD COLUMN     "firstPurchaseOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "promo_game" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "title" VARCHAR(80) NOT NULL DEFAULT 'Play & win a discount',
    "subtitle" VARCHAR(200) NOT NULL DEFAULT 'Answer 3 quick questions and unlock a discount on your first course or book.',
    "round" INTEGER NOT NULL DEFAULT 1,
    "validHours" INTEGER NOT NULL DEFAULT 72,
    "firstPurchaseOnly" BOOLEAN NOT NULL DEFAULT true,
    "questions" JSONB NOT NULL,
    "prizes" JSONB NOT NULL,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "promo_game_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "promo_game_plays" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "correct" INTEGER NOT NULL,
    "total" INTEGER NOT NULL,
    "prizeId" VARCHAR(40) NOT NULL,
    "prizeLabel" VARCHAR(80) NOT NULL,
    "couponId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "promo_game_plays_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "promo_game_plays_couponId_key" ON "promo_game_plays"("couponId");

-- CreateIndex
CREATE INDEX "promo_game_plays_round_prizeId_idx" ON "promo_game_plays"("round", "prizeId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_game_plays_userId_round_key" ON "promo_game_plays"("userId", "round");

-- AddForeignKey
ALTER TABLE "promo_game_plays" ADD CONSTRAINT "promo_game_plays_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "promo_game_plays" ADD CONSTRAINT "promo_game_plays_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE SET NULL ON UPDATE CASCADE;
