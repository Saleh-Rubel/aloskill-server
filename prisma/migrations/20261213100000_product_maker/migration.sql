-- Admins can list a product on behalf of a registered creator (maker). The
-- maker becomes the owner; this column records who it was listed for.
ALTER TABLE "products" ADD COLUMN "makerProfileId" TEXT;

CREATE INDEX "products_makerProfileId_idx" ON "products"("makerProfileId");

ALTER TABLE "products" ADD CONSTRAINT "products_makerProfileId_fkey" FOREIGN KEY ("makerProfileId") REFERENCES "instructor_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: books uploaded with only a typed author name get linked to the
-- author profile with exactly that name, when exactly one such profile exists.
-- This is the same match the book form already makes when a book is saved, so
-- instructor authors see these older books in their dashboard too.
UPDATE "books" b
SET "authorProfileId" = a."id", "author" = a."name"
FROM "book_authors" a
WHERE b."authorProfileId" IS NULL
  AND b."deletedAt" IS NULL
  AND a."deletedAt" IS NULL
  AND a."isActive" = true
  AND lower(btrim(a."name")) = lower(btrim(b."author"))
  AND (
    SELECT count(*) FROM "book_authors" a2
    WHERE a2."deletedAt" IS NULL AND a2."isActive" = true
      AND lower(btrim(a2."name")) = lower(btrim(b."author"))
  ) = 1;

-- Admin uploads are made on the author's behalf. Published books (anything but
-- a draft) that an admin owns, whose main author is linked to an approved,
-- active instructor, now belong to that instructor: they can edit them and are
-- paid for future sales. Past sales stay settled as they were.
-- Where the commission rate came from defaults (not a custom per-book rate),
-- the instructor's own book rate is used when they have one.
WITH handover AS (
  SELECT b."id" AS book_id, ip."userId" AS instructor_user_id, ip."bookCommissionRate" AS rate
  FROM "books" b
  JOIN "book_authors" a ON a."id" = b."authorProfileId"
  JOIN "instructor_profiles" ip ON ip."id" = a."instructorProfileId"
  JOIN "users" u ON u."id" = ip."userId"
  WHERE b."deletedAt" IS NULL
    AND b."status" <> 'DRAFT'
    AND ip."status" = 'APPROVED' AND ip."deletedAt" IS NULL
    AND u."deletedAt" IS NULL AND u."status" = 'ACTIVE'
    AND b."ownerId" <> ip."userId"
    AND EXISTS (
      SELECT 1 FROM "user_role_assignments" r
      WHERE r."userId" = b."ownerId" AND r."role" = 'ADMIN'
    )
)
UPDATE "books" b
SET "ownerId" = h.instructor_user_id,
    "commissionRate" = CASE
      WHEN b."commissionApprovedAt" IS NOT NULL AND b."commissionSource" IS DISTINCT FROM 'PRODUCT' AND h.rate IS NOT NULL
        THEN h.rate ELSE b."commissionRate" END,
    "commissionSource" = CASE
      WHEN b."commissionApprovedAt" IS NOT NULL AND b."commissionSource" IS DISTINCT FROM 'PRODUCT' AND h.rate IS NOT NULL
        THEN 'INSTRUCTOR' ELSE b."commissionSource" END
FROM handover h
WHERE b."id" = h.book_id;
