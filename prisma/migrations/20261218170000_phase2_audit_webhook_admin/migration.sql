-- Phase 2: session revocation support and webhook administration / retry policy.

-- CreateTable Session
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Session_userId_idx" ON "Session"("userId");

ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable WebhookEvent
ALTER TABLE "WebhookEvent"
  ADD COLUMN "errorCategory" TEXT,
  ADD COLUMN "manualRetryCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lastManualRetryBy" TEXT,
  ADD COLUMN "lastManualRetryReason" TEXT,
  ADD COLUMN "lastManualRetryAt" TIMESTAMP(3);

-- CreateTable WebhookAttempt
CREATE TABLE "WebhookAttempt" (
    "id" TEXT NOT NULL,
    "webhookEventId" TEXT NOT NULL,
    "attemptNumber" INTEGER NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'STARTED',
    "errorCategory" TEXT,
    "error" TEXT,
    "actorUserId" TEXT,
    "reason" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    CONSTRAINT "WebhookAttempt_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WebhookAttempt_webhookEventId_startedAt_idx"
  ON "WebhookAttempt"("webhookEventId", "startedAt");

ALTER TABLE "WebhookAttempt" ADD CONSTRAINT "WebhookAttempt_webhookEventId_fkey"
  FOREIGN KEY ("webhookEventId") REFERENCES "WebhookEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
