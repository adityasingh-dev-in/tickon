/*
  Warnings:

  - You are about to drop the column `purpose` on the `EmailOtp` table. All the data in the column will be lost.

*/
-- DropIndex
DROP INDEX "EmailOtp_email_purpose_idx";

-- AlterTable
ALTER TABLE "EmailOtp" DROP COLUMN "purpose";

-- DropEnum
DROP TYPE "OtpPurpose";

-- CreateIndex
CREATE INDEX "EmailOtp_email_idx" ON "EmailOtp"("email");
