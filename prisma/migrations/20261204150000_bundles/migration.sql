-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "bundleId" TEXT;

-- CreateTable
CREATE TABLE "bundles" (
    "id" TEXT NOT NULL,
    "instructorId" TEXT NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "slug" VARCHAR(140) NOT NULL,
    "description" TEXT,
    "thumbnailUrl" TEXT,
    "price" DECIMAL(15,2) NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "disabledByAdminAt" TIMESTAMP(3),
    "disabledReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "bundles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bundle_items" (
    "id" TEXT NOT NULL,
    "bundleId" TEXT NOT NULL,
    "courseId" TEXT,
    "bookId" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "bundle_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bundles_slug_key" ON "bundles"("slug");

-- CreateIndex
CREATE INDEX "bundles_instructorId_deletedAt_idx" ON "bundles"("instructorId", "deletedAt");

-- CreateIndex
CREATE INDEX "bundles_isActive_deletedAt_idx" ON "bundles"("isActive", "deletedAt");

-- CreateIndex
CREATE INDEX "bundle_items_courseId_idx" ON "bundle_items"("courseId");

-- CreateIndex
CREATE INDEX "bundle_items_bookId_idx" ON "bundle_items"("bookId");

-- CreateIndex
CREATE UNIQUE INDEX "bundle_items_bundleId_courseId_key" ON "bundle_items"("bundleId", "courseId");

-- CreateIndex
CREATE UNIQUE INDEX "bundle_items_bundleId_bookId_key" ON "bundle_items"("bundleId", "bookId");

-- CreateIndex
CREATE INDEX "order_items_bundleId_idx" ON "order_items"("bundleId");

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_bundleId_fkey" FOREIGN KEY ("bundleId") REFERENCES "bundles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_bundleId_fkey" FOREIGN KEY ("bundleId") REFERENCES "bundles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "books"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Each bundle item is exactly one course or one book.
ALTER TABLE "bundle_items" ADD CONSTRAINT "bundle_items_one_target_chk" CHECK (("courseId" IS NULL) <> ("bookId" IS NULL));
