-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "preferredCourier" "Courier";

-- CreateTable
CREATE TABLE "courier_settings" (
    "courier" "Courier" NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT false,
    "isPaused" BOOLEAN NOT NULL DEFAULT false,
    "pauseReason" TEXT,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "courier_settings_pkey" PRIMARY KEY ("courier")
);


-- Steadfast is already live; keep it on. Pathao and RedX start off.
INSERT INTO "courier_settings" ("courier", "isEnabled", "isPaused", "updatedAt")
VALUES ('STEADFAST', true, false, CURRENT_TIMESTAMP)
ON CONFLICT ("courier") DO NOTHING;
