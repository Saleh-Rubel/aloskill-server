-- CreateTable
CREATE TABLE "site_appearance" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "bodyFont" TEXT NOT NULL DEFAULT 'inter',
    "headingFont" TEXT NOT NULL DEFAULT 'playfair-display',
    "baseFontSize" INTEGER NOT NULL DEFAULT 16,
    "primaryColor" TEXT NOT NULL DEFAULT '#da7c36',
    "primaryLight" TEXT NOT NULL DEFAULT '#fc9759',
    "primaryDark" TEXT NOT NULL DEFAULT '#d15100',
    "navyColor" TEXT NOT NULL DEFAULT '#0d1f3c',
    "navyDeep" TEXT NOT NULL DEFAULT '#070f1e',
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "site_appearance_pkey" PRIMARY KEY ("id")
);
