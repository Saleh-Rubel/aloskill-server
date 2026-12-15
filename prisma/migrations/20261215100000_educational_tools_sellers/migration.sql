-- Educational tools sellers: SELLER role, seller profiles, admin product
-- categories, seller products/combos/coupons. Additive only.

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'SELLER';

-- AlterTable
ALTER TABLE "bundle_items" ADD COLUMN     "productId" TEXT,
ADD COLUMN     "quantity" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "bundles" ADD COLUMN     "sellerId" TEXT,
ALTER COLUMN "instructorId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "coupons" ADD COLUMN     "sellerId" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "bookAuthor" VARCHAR(200),
ADD COLUMN     "bookPublisher" VARCHAR(200),
ADD COLUMN     "changesReviewNote" TEXT,
ADD COLUMN     "isbn" VARCHAR(20),
ADD COLUMN     "mrp" DECIMAL(15,2),
ADD COLUMN     "pendingChanges" JSONB,
ADD COLUMN     "pendingChangesAt" TIMESTAMP(3),
ADD COLUMN     "sellerProfileId" TEXT;

-- CreateTable
CREATE TABLE "seller_profiles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "contactName" VARCHAR(100) NOT NULL,
    "shopName" VARCHAR(120),
    "slug" VARCHAR(60) NOT NULL,
    "logoUrl" TEXT,
    "encryptedPhone" TEXT NOT NULL,
    "phoneLastFour" CHAR(4) NOT NULL,
    "address" VARCHAR(255) NOT NULL,
    "district" VARCHAR(40) NOT NULL,
    "status" "ApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "reviewNote" VARCHAR(1000),
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "suspendedAt" TIMESTAMP(3),
    "suspendReason" VARCHAR(1000),
    "productCommissionRate" DECIMAL(5,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "seller_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_categories" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "slug" VARCHAR(100) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_categories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "seller_profiles_userId_key" ON "seller_profiles"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "seller_profiles_slug_key" ON "seller_profiles"("slug");

-- CreateIndex
CREATE INDEX "seller_profiles_status_createdAt_idx" ON "seller_profiles"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "product_categories_name_key" ON "product_categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "product_categories_slug_key" ON "product_categories"("slug");

-- CreateIndex
CREATE INDEX "product_categories_isActive_position_idx" ON "product_categories"("isActive", "position");

-- CreateIndex
CREATE INDEX "bundle_items_productId_idx" ON "bundle_items"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "bundle_items_bundleId_productId_key" ON "bundle_items"("bundleId", "productId");

-- CreateIndex
CREATE INDEX "bundles_sellerId_deletedAt_idx" ON "bundles"("sellerId", "deletedAt");

-- CreateIndex
CREATE INDEX "coupons_sellerId_idx" ON "coupons"("sellerId");

-- CreateIndex
CREATE INDEX "products_sellerProfileId_createdAt_idx" ON "products"("sellerProfileId", "createdAt");

-- CreateIndex
CREATE INDEX "products_category_idx" ON "products"("category");

-- AddForeignKey
ALTER TABLE "seller_profiles" ADD CONSTRAINT "seller_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_sellerProfileId_fkey" FOREIGN KEY ("sellerProfileId") REFERENCES "seller_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Starter product categories (admins can rename, reorder, hide or add more).
INSERT INTO "product_categories" ("id", "name", "slug", "position", "isActive", "createdAt", "updatedAt") VALUES
  (gen_random_uuid()::text, 'Books', 'books', 1, true, NOW(), NOW()),
  (gen_random_uuid()::text, 'Stationery', 'stationery', 2, true, NOW(), NOW()),
  (gen_random_uuid()::text, 'Pens and writing', 'pens-and-writing', 3, true, NOW(), NOW()),
  (gen_random_uuid()::text, 'Educational toys', 'educational-toys', 4, true, NOW(), NOW()),
  (gen_random_uuid()::text, 'Learning tools', 'learning-tools', 5, true, NOW(), NOW()),
  (gen_random_uuid()::text, 'Art and craft', 'art-and-craft', 6, true, NOW(), NOW())
ON CONFLICT DO NOTHING;

-- A bundle item is exactly one of a course, an e-book or a product.
ALTER TABLE "bundle_items" DROP CONSTRAINT IF EXISTS "bundle_items_one_target_chk";
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_one_target_chk" CHECK (
  (("courseId" IS NOT NULL)::int + ("bookId" IS NOT NULL)::int + ("productId" IS NOT NULL)::int) = 1
);
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_quantity_chk" CHECK ("quantity" BETWEEN 1 AND 20);
-- A bundle belongs to exactly one instructor or one seller.
ALTER TABLE "bundles" ADD CONSTRAINT "bundles_one_owner_chk" CHECK (("instructorId" IS NULL) <> ("sellerId" IS NULL));
