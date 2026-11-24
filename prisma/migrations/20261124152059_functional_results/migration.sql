-- AlterTable
ALTER TABLE "Run" ADD COLUMN     "results" JSONB NOT NULL DEFAULT '[]';
