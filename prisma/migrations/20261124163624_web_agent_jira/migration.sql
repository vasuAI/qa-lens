-- AlterTable
ALTER TABLE "Issue" ADD COLUMN     "jiraKey" TEXT,
ADD COLUMN     "jiraUrl" TEXT;

-- AlterTable
ALTER TABLE "Module" ADD COLUMN     "webUrl" TEXT NOT NULL DEFAULT '';
