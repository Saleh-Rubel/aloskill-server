-- Admins can list a product for a registered creator (maker). The admin stays
-- the owner (and seller); the maker sees it in their dashboard and creator page.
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
