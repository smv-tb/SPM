-- Share register (Companies House plan, C1): classes, members and an insert-only
-- event log. Holdings and the statement of capital are derived from the events, so
-- the rules that keep them honest live here as well as in
-- src/lib/companies-house/share-register.ts.


-- CreateEnum
CREATE TYPE "ShareMemberKind" AS ENUM ('INDIVIDUAL', 'CORPORATE');

-- CreateEnum
CREATE TYPE "ShareEventKind" AS ENUM ('ALLOTMENT', 'TRANSFER', 'CANCELLATION');

-- CreateEnum
CREATE TYPE "ShareConsideration" AS ENUM ('CASH', 'NON_CASH');

-- CreateTable
CREATE TABLE "share_classes" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'GBP',
    "nominalValue" DECIMAL(18,6) NOT NULL,
    "rights" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "share_classes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "share_members" (
    "id" TEXT NOT NULL,
    "kind" "ShareMemberKind" NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "share_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "share_events" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "kind" "ShareEventKind" NOT NULL,
    "date" DATE NOT NULL,
    "classId" TEXT NOT NULL,
    "memberId" TEXT,
    "fromMemberId" TEXT,
    "toMemberId" TEXT,
    "shares" INTEGER NOT NULL,
    "pricePerShare" DECIMAL(18,6),
    "unpaidPerShare" DECIMAL(18,6),
    "consideration" "ShareConsideration",
    "considerationNote" TEXT,
    "authority" TEXT,
    "journalId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "share_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "share_events_seq_key" ON "share_events"("seq");

-- CreateIndex
CREATE UNIQUE INDEX "share_events_journalId_key" ON "share_events"("journalId");

-- CreateIndex
CREATE INDEX "share_events_classId_date_seq_idx" ON "share_events"("classId", "date", "seq");

-- CreateIndex
CREATE INDEX "share_events_memberId_idx" ON "share_events"("memberId");

-- CreateIndex
CREATE INDEX "share_events_fromMemberId_idx" ON "share_events"("fromMemberId");

-- CreateIndex
CREATE INDEX "share_events_toMemberId_idx" ON "share_events"("toMemberId");

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_classId_fkey" FOREIGN KEY ("classId") REFERENCES "share_classes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_memberId_fkey" FOREIGN KEY ("memberId") REFERENCES "share_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_fromMemberId_fkey" FOREIGN KEY ("fromMemberId") REFERENCES "share_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_toMemberId_fkey" FOREIGN KEY ("toMemberId") REFERENCES "share_members"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "share_events" ADD CONSTRAINT "share_events_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ─── Shape rules ───────────────────────────────────────────────────────────

ALTER TABLE "share_classes"
  ADD CONSTRAINT "share_classes_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 100),
  ADD CONSTRAINT "share_classes_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "share_classes_nominal_check" CHECK ("nominalValue" > 0),
  ADD CONSTRAINT "share_classes_rights_check" CHECK (length(btrim("rights")) > 0);

CREATE UNIQUE INDEX "share_classes_name_key" ON "share_classes" (lower(btrim("name")));

ALTER TABLE "share_members"
  ADD CONSTRAINT "share_members_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 200),
  ADD CONSTRAINT "share_members_address_check" CHECK (length(btrim("address")) > 0);

ALTER TABLE "share_events"
  ADD CONSTRAINT "share_events_shares_check" CHECK ("shares" > 0),
  ADD CONSTRAINT "share_events_amounts_check"
    CHECK (("pricePerShare" IS NULL OR "pricePerShare" > 0) AND ("unpaidPerShare" IS NULL OR "unpaidPerShare" >= 0)),
  ADD CONSTRAINT "share_events_note_check"
    CHECK ("considerationNote" IS NULL OR length(btrim("considerationNote")) > 0),
  ADD CONSTRAINT "share_events_shape_check" CHECK (
    CASE "kind"
      WHEN 'ALLOTMENT' THEN
        "memberId" IS NOT NULL AND "fromMemberId" IS NULL AND "toMemberId" IS NULL
        AND "pricePerShare" IS NOT NULL AND "unpaidPerShare" IS NOT NULL
        AND "unpaidPerShare" <= "pricePerShare"
        AND "consideration" IS NOT NULL
        AND ("consideration" = 'CASH' OR "considerationNote" IS NOT NULL)
      WHEN 'TRANSFER' THEN
        "memberId" IS NULL AND "fromMemberId" IS NOT NULL AND "toMemberId" IS NOT NULL
        AND "fromMemberId" <> "toMemberId"
        AND "pricePerShare" IS NULL AND "unpaidPerShare" IS NULL
        AND "consideration" IS NULL AND "journalId" IS NULL
      WHEN 'CANCELLATION' THEN
        "memberId" IS NOT NULL AND "fromMemberId" IS NULL AND "toMemberId" IS NULL
        AND "pricePerShare" IS NULL AND "unpaidPerShare" IS NOT NULL
        AND "consideration" IS NULL AND "journalId" IS NULL
    END
  ),
  -- Only a cash allotment posts to the ledger.
  ADD CONSTRAINT "share_events_journal_check"
    CHECK ("journalId" IS NULL OR ("kind" = 'ALLOTMENT' AND "consideration" = 'CASH'));

-- ─── Classes: the nominal value and currency are fixed once shares exist ───

CREATE FUNCTION "share_classes_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW."nominalValue" <> OLD."nominalValue" OR NEW."currency" <> OLD."currency")
     AND EXISTS (SELECT 1 FROM "share_events" WHERE "classId" = OLD."id") THEN
    RAISE EXCEPTION 'A share class with events cannot change its nominal value or currency'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "share_classes_guard"
  BEFORE UPDATE ON "share_classes"
  FOR EACH ROW EXECUTE FUNCTION "share_classes_guard"();

CREATE FUNCTION "share_classes_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Share classes are archived, never deleted' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "share_classes_no_delete"
  BEFORE DELETE ON "share_classes"
  FOR EACH ROW EXECUTE FUNCTION "share_classes_no_delete"();

-- ─── Events: insert-only ───────────────────────────────────────────────────

CREATE FUNCTION "share_events_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Share events cannot be changed or deleted; record a correcting event'
    USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "share_events_immutable"
  BEFORE UPDATE OR DELETE ON "share_events"
  FOR EACH ROW EXECUTE FUNCTION "share_events_immutable"();

-- ─── Events: per-row rules that need the class ─────────────────────────────

CREATE FUNCTION "share_events_insert_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cls "share_classes"%ROWTYPE;
BEGIN
  SELECT * INTO cls FROM "share_classes" WHERE "id" = NEW."classId";
  IF cls."archivedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Share class % is archived', cls."name" USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."kind" = 'ALLOTMENT' AND NEW."pricePerShare" < cls."nominalValue" THEN
    RAISE EXCEPTION 'Shares cannot be allotted below their nominal value'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "share_events_insert_guard"
  BEFORE INSERT ON "share_events"
  FOR EACH ROW EXECUTE FUNCTION "share_events_insert_guard"();

-- ─── Events: no holding, and no class unpaid amount, ever goes negative ────
-- Re-checked at commit over the class's whole history in (date, seq) order, so a
-- backdated event that breaks later history is refused. The class row is locked
-- first, so two commits touching one class queue and the second sees the first.

CREATE FUNCTION "share_events_balance_check"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "share_classes" WHERE "id" = NEW."classId" FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM (
      SELECT sum("delta") OVER (PARTITION BY "member" ORDER BY "date", "seq") AS "balance"
      FROM (
        SELECT "date", "seq", "memberId" AS "member", "shares" AS "delta"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'ALLOTMENT'
        UNION ALL
        SELECT "date", "seq", "fromMemberId", -"shares"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'TRANSFER'
        UNION ALL
        SELECT "date", "seq", "toMemberId", "shares"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'TRANSFER'
        UNION ALL
        SELECT "date", "seq", "memberId", -"shares"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'CANCELLATION'
      ) AS "d"
    ) AS "running" WHERE "balance" < 0
  ) THEN
    RAISE EXCEPTION 'That would take a member''s holding below zero'
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1 FROM (
      SELECT sum("delta") OVER (ORDER BY "date", "seq") AS "balance"
      FROM (
        SELECT "date", "seq", "unpaidPerShare" * "shares" AS "delta"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'ALLOTMENT'
        UNION ALL
        SELECT "date", "seq", -"unpaidPerShare" * "shares"
          FROM "share_events" WHERE "classId" = NEW."classId" AND "kind" = 'CANCELLATION'
      ) AS "d"
    ) AS "running" WHERE "balance" < 0
  ) THEN
    RAISE EXCEPTION 'Cancelled unpaid exceeds the class''s unpaid amount'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "share_events_balance_check"
  AFTER INSERT ON "share_events"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "share_events_balance_check"();

-- ─── Ledger: 3010 Share premium, for the part of an issue price above nominal ──

INSERT INTO "ledger_accounts" ("id", "code", "name", "type", "isSystem", "updatedAt")
VALUES (gen_random_uuid()::text, '3010', 'Share premium', 'EQUITY', true, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

-- A share allotment's journal is covered by the register, like any document's: it takes
-- no receipt (an unpaid call is debited to 1300, which would otherwise look like spending).
CREATE OR REPLACE FUNCTION "journal_takes_receipts"(p_entry text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT e."sourceType" <> 'REVERSAL'
     AND NOT EXISTS (SELECT 1 FROM "invoices" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "credit_notes" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "customer_payments" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "bills" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "supplier_payments" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "share_events" WHERE "journalId" = p_entry)
    FROM "journal_entries" e WHERE e."id" = p_entry
$$;
