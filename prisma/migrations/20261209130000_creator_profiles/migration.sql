-- CreateEnum
CREATE TYPE "CreatorSpecialtyType" AS ENUM ('INSTRUCTOR', 'AUTHOR', 'MAKER');

-- AlterTable
ALTER TABLE "instructor_profiles" ADD COLUMN     "coverImageUrl" TEXT,
ADD COLUMN     "headline" VARCHAR(120),
ADD COLUMN     "previousSlugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "slug" VARCHAR(40),
ADD COLUMN     "slugChangedAt" TIMESTAMP(3),
ALTER COLUMN "nationality" DROP NOT NULL,
ALTER COLUMN "courseLevel" DROP NOT NULL,
ALTER COLUMN "courseType" DROP NOT NULL,
ALTER COLUMN "prevTeachingApproach" DROP NOT NULL,
ALTER COLUMN "language" DROP NOT NULL,
ALTER COLUMN "proposedCourseCategory" DROP NOT NULL;

-- CreateTable
CREATE TABLE "creator_specialties" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "specialty" "CreatorSpecialtyType" NOT NULL,
    "status" "ApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "answers" JSONB,
    "reviewNote" VARCHAR(1000),
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_specialties_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "creator_specialties_specialty_status_idx" ON "creator_specialties"("specialty", "status");

-- CreateIndex
CREATE UNIQUE INDEX "creator_specialties_profileId_specialty_key" ON "creator_specialties"("profileId", "specialty");

-- CreateIndex
CREATE UNIQUE INDEX "instructor_profiles_slug_key" ON "instructor_profiles"("slug");

-- AddForeignKey
ALTER TABLE "creator_specialties" ADD CONSTRAINT "creator_specialties_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "instructor_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Backfill: every existing profile gets a public slug. A linked book-author slug is reused so
-- /authors/<slug> links keep pointing at the same name; otherwise the slug comes from the display name.
WITH base AS (
  SELECT
    ip."id",
    ip."createdAt",
    CASE
      WHEN ba."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(ba."slug") BETWEEN 3 AND 40 THEN ba."slug"
      ELSE left(
        trim(both '-' from lower(regexp_replace(ip."displayName", '[^A-Za-z0-9]+', '-', 'g'))),
        34
      )
    END AS candidate
  FROM "instructor_profiles" ip
  LEFT JOIN "book_authors" ba ON ba."instructorProfileId" = ip."id"
  WHERE ip."slug" IS NULL
),
cleaned AS (
  SELECT
    "id",
    "createdAt",
    CASE
      WHEN length(trim(both '-' from candidate)) < 3
        THEN 'creator-' || left(replace("id", '-', ''), 8)
      ELSE trim(both '-' from candidate)
    END AS candidate
  FROM base
),
ranked AS (
  SELECT
    "id",
    candidate,
    row_number() OVER (PARTITION BY candidate ORDER BY "createdAt", "id") AS rn
  FROM cleaned
)
UPDATE "instructor_profiles" ip
SET "slug" = CASE
  WHEN r.rn = 1 THEN r.candidate
  ELSE left(r.candidate, 34) || '-' || left(replace(r."id", '-', ''), 5)
END
FROM ranked r
WHERE ip."id" = r."id";

-- Backfill: everyone who applied before specialties existed applied as an instructor.
INSERT INTO "creator_specialties" ("id", "profileId", "specialty", "status", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, ip."id", 'INSTRUCTOR', ip."status", ip."createdAt", CURRENT_TIMESTAMP
FROM "instructor_profiles" ip
ON CONFLICT ("profileId", "specialty") DO NOTHING;

-- Creators who already sell books are authors; creators who already sell products are makers.
INSERT INTO "creator_specialties" ("id", "profileId", "specialty", "status", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, ip."id", 'AUTHOR', ip."status", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "instructor_profiles" ip
WHERE EXISTS (SELECT 1 FROM "books" b WHERE b."ownerId" = ip."userId" AND b."deletedAt" IS NULL)
   OR EXISTS (SELECT 1 FROM "book_authors" ba WHERE ba."instructorProfileId" = ip."id")
ON CONFLICT ("profileId", "specialty") DO NOTHING;

INSERT INTO "creator_specialties" ("id", "profileId", "specialty", "status", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, ip."id", 'MAKER', ip."status", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "instructor_profiles" ip
WHERE EXISTS (SELECT 1 FROM "products" p WHERE p."ownerId" = ip."userId")
ON CONFLICT ("profileId", "specialty") DO NOTHING;
