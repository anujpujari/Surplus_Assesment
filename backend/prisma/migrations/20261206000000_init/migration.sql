
-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('PENDING', 'PROCESSING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "AttemptResult" AS ENUM ('IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'ABANDONED');

-- CreateTable
CREATE TABLE "webhook_events" (
    "id" UUID NOT NULL,
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "EventStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "attempts_in_cycle" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "retry_generation" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_by" TEXT,
    "lease_expires_at" TIMESTAMPTZ(3),
    "lease_token" BIGINT NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processing_attempts" (
    "id" UUID NOT NULL,
    "webhook_event_id" UUID NOT NULL,
    "attempt_number" INTEGER NOT NULL,
    "retry_generation" INTEGER NOT NULL,
    "worker_id" TEXT NOT NULL,
    "lease_token" BIGINT NOT NULL,
    "result" "AttemptResult" NOT NULL DEFAULT 'IN_PROGRESS',
    "error" TEXT,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "processing_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_orders" (
    "id" UUID NOT NULL,
    "order_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_orders_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "webhook_events_event_id_key" ON "webhook_events"("event_id");

-- CreateIndex
CREATE INDEX "webhook_events_created_at_idx" ON "webhook_events"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "processing_attempts_webhook_event_id_attempt_number_key" ON "processing_attempts"("webhook_event_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "processed_orders_event_id_key" ON "processed_orders"("event_id");

-- CreateIndex
CREATE INDEX "processed_orders_order_id_idx" ON "processed_orders"("order_id");

-- AddForeignKey
ALTER TABLE "processing_attempts" ADD CONSTRAINT "processing_attempts_webhook_event_id_fkey" FOREIGN KEY ("webhook_event_id") REFERENCES "webhook_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Hand-written additions (Prisma's schema language cannot express these).
-- ---------------------------------------------------------------------------

-- Claim query: "runnable events ordered by next_attempt_at".
CREATE INDEX "webhook_events_runnable_idx"
  ON "webhook_events" ("next_attempt_at")
  WHERE "status" IN ('PENDING', 'RETRY_WAIT');

-- Reaper query: "PROCESSING events whose lease has expired".
CREATE INDEX "webhook_events_leased_idx"
  ON "webhook_events" ("lease_expires_at")
  WHERE "status" = 'PROCESSING';

-- Invariants the database enforces for us.
ALTER TABLE "webhook_events"
  ADD CONSTRAINT "webhook_events_counters_chk"
    CHECK ("attempt_count" >= 0 AND "attempts_in_cycle" >= 0 AND "max_attempts" >= 1
           AND "attempts_in_cycle" <= "attempt_count"),
  ADD CONSTRAINT "webhook_events_lease_chk"
    CHECK (("status" = 'PROCESSING') = ("locked_by" IS NOT NULL AND "lease_expires_at" IS NOT NULL));
