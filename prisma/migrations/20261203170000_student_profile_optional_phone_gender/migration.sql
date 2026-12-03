-- One-tap Google sign-up: students may not have a phone number or gender yet.
-- Existing rows keep their values; nothing is backfilled or deleted.
ALTER TABLE "student_profiles" ALTER COLUMN "encryptedPhone" DROP NOT NULL;
ALTER TABLE "student_profiles" ALTER COLUMN "phoneLastFour" DROP NOT NULL;
ALTER TABLE "student_profiles" ALTER COLUMN "gender" DROP NOT NULL;
