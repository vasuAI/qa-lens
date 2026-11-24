-- AlterTable
ALTER TABLE "Module" ADD COLUMN     "apkActivity" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "apkFile" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "apkName" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "apkPackage" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "apkUploadedAt" TIMESTAMP(3),
ADD COLUMN     "apkVersion" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Run" ADD COLUMN     "steps" JSONB NOT NULL DEFAULT '[]';
