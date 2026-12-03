-- AlterTable
ALTER TABLE "platform_settings" DROP COLUMN "smtpHost",
DROP COLUMN "smtpPassword",
DROP COLUMN "smtpPort",
DROP COLUMN "smtpUser",
ADD COLUMN     "maintenanceMessage" TEXT,
ADD COLUMN     "ogImage" TEXT,
ADD COLUMN     "seoDescription" TEXT,
ADD COLUMN     "seoTitle" TEXT,
ADD COLUMN     "whatsappMessage" TEXT,
ADD COLUMN     "whatsappNumber" TEXT;

