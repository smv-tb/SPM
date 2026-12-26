-- Notifications waiting to be sent, one row per channel (and per person where
-- the channel addresses people), so an outage at the other end delays an alert
-- instead of losing it. Finished rows are pruned by the application.

CREATE TYPE "NotificationChannel" AS ENUM ('WEBHOOK', 'TOWNCRYER');
CREATE TYPE "NotificationStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

CREATE TABLE "notification_deliveries" (
  "id"            TEXT NOT NULL,
  "alertId"       TEXT NOT NULL,
  "channel"       "NotificationChannel" NOT NULL,
  "recipientId"   TEXT,
  "payload"       JSONB NOT NULL,
  "status"        "NotificationStatus" NOT NULL DEFAULT 'PENDING',
  "attempts"      INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastError"     TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt"        TIMESTAMP(3),

  CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "notification_deliveries_recipientId_fkey"
    FOREIGN KEY ("recipientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "notification_deliveries_status_nextAttemptAt_idx" ON "notification_deliveries"("status", "nextAttemptAt");
CREATE INDEX "notification_deliveries_recipientId_idx" ON "notification_deliveries"("recipientId");
