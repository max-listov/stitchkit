-- CreateEnum
CREATE TYPE "InquiryNotice" AS ENUM ('none', 'waiting', 'failing', 'sent');

-- CreateTable
CREATE TABLE "Inquiry" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notice" "InquiryNotice" NOT NULL,
    "noticeError" TEXT,

    CONSTRAINT "Inquiry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Inquiry_key_key" ON "Inquiry"("key");

-- CreateIndex
CREATE INDEX "Inquiry_notice_idx" ON "Inquiry"("notice");
