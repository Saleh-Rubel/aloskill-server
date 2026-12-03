-- CreateEnum
CREATE TYPE "InstructorTier" AS ENUM ('NONE', 'GOLD', 'PLATINUM', 'PREMIUM');

-- CreateTable
CREATE TABLE "admin_access" (
    "userId" TEXT NOT NULL,
    "permissions" TEXT[],
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_access_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "points_entries" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "sourceId" VARCHAR(80) NOT NULL,
    "note" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "points_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_achievements" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "earnedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_achievements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gamification_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "lessonPoints" INTEGER NOT NULL DEFAULT 10,
    "coursePoints" INTEGER NOT NULL DEFAULT 100,
    "quizPoints" INTEGER NOT NULL DEFAULT 20,
    "reviewPoints" INTEGER NOT NULL DEFAULT 5,
    "goldMinRating" DECIMAL(2,1) NOT NULL DEFAULT 4.5,
    "goldMinStudents" INTEGER NOT NULL DEFAULT 100,
    "goldMinRevenue" DECIMAL(15,2) NOT NULL DEFAULT 50000,
    "goldMinCompletion" INTEGER NOT NULL DEFAULT 50,
    "platinumMinRating" DECIMAL(2,1) NOT NULL DEFAULT 4.8,
    "platinumMinStudents" INTEGER NOT NULL DEFAULT 500,
    "platinumMinRevenue" DECIMAL(15,2) NOT NULL DEFAULT 200000,
    "platinumMinCompletion" INTEGER NOT NULL DEFAULT 70,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gamification_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "instructor_badges" (
    "instructorId" TEXT NOT NULL,
    "computedTier" "InstructorTier" NOT NULL DEFAULT 'NONE',
    "manualTier" "InstructorTier",
    "metrics" JSONB,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "instructor_badges_pkey" PRIMARY KEY ("instructorId")
);

-- CreateIndex
CREATE INDEX "points_entries_userId_createdAt_idx" ON "points_entries"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "points_entries_createdAt_idx" ON "points_entries"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "points_entries_userId_reason_sourceId_key" ON "points_entries"("userId", "reason", "sourceId");

-- CreateIndex
CREATE INDEX "user_achievements_code_idx" ON "user_achievements"("code");

-- CreateIndex
CREATE UNIQUE INDEX "user_achievements_userId_code_key" ON "user_achievements"("userId", "code");

-- AddForeignKey
ALTER TABLE "admin_access" ADD CONSTRAINT "admin_access_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "points_entries" ADD CONSTRAINT "points_entries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_achievements" ADD CONSTRAINT "user_achievements_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instructor_badges" ADD CONSTRAINT "instructor_badges_instructorId_fkey" FOREIGN KEY ("instructorId") REFERENCES "instructor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

