-- Phase 1 financial correctness:
--  * record gross paid amount, provider fee and actual credited (net) amount on salary events
--  * distinguish provider fees in journal entries
--  * make webhook processing durable and retryable

-- AlterEnum
ALTER TYPE "JournalType" ADD VALUE 'PROVIDER_FEE';

-- AlterEnum
ALTER TYPE "WebhookStatus" ADD VALUE 'RETRYING';

-- AlterTable SalaryEvent
ALTER TABLE "SalaryEvent"
  ADD COLUMN "fee" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "feePaidBy" TEXT,
  ADD COLUMN "creditedAmount" BIGINT NOT NULL DEFAULT 0;

-- Existing salary events were distributed using amountPaid (no fee data was stored).
UPDATE "SalaryEvent" SET "creditedAmount" = "amountPaid";
ALTER TABLE "SalaryEvent" ALTER COLUMN "creditedAmount" DROP DEFAULT;

-- AlterTable WebhookEvent
ALTER TABLE "WebhookEvent"
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastAttemptAt" TIMESTAMP(3),
  ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
  ADD COLUMN "lockedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "WebhookEvent_status_nextAttemptAt_idx" ON "WebhookEvent"("status", "nextAttemptAt");
