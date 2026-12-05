-- DropIndex
DROP INDEX "promo_game_plays_round_prizeId_idx";

-- DropIndex
DROP INDEX "promo_game_plays_userId_round_key";

-- AlterTable
ALTER TABLE "promo_game" ADD COLUMN     "endsAt" TIMESTAMP(3),
ADD COLUMN     "priority" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "startsAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "promo_game_plays" ADD COLUMN     "game" VARCHAR(20) NOT NULL DEFAULT 'quiz',
ADD COLUMN     "summary" JSONB;

-- CreateIndex
CREATE INDEX "promo_game_plays_game_round_prizeId_idx" ON "promo_game_plays"("game", "round", "prizeId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_game_plays_userId_game_round_key" ON "promo_game_plays"("userId", "game", "round");

