-- Year-end (Phase 9; design in docs/accounting/PHASE-9-PLAN.md): financial years
-- and checklist acknowledgements (9.1, 9.3, 9.5), the fixed-asset register and
-- grant release schedules (9.2), R&D cost tags (R.1) and the journal source
-- types they post with. The rules here repeat src/lib/accounting/year-end.ts and
-- friends, so a script or a psql session cannot get round them.
-- Chart accounts for corporation tax and the R&D credit (8500, 4200, 1310) wait
-- for the accountant to confirm the codes.

-- CreateEnum
CREATE TYPE "FinancialYearStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "DepreciationMethod" AS ENUM ('STRAIGHT_LINE', 'REDUCING_BALANCE');

-- CreateEnum
CREATE TYPE "GrantReleaseBasis" AS ENUM ('COSTS', 'TIME');

-- CreateEnum
CREATE TYPE "RdCostCategory" AS ENUM ('STAFF', 'EPW', 'SUBCONTRACTOR', 'CONSUMABLES', 'SOFTWARE', 'DATA_CLOUD');

-- AlterEnum (PostgreSQL 12+ allows several values in one transaction, as long
-- as nothing in it uses them; the triggers below only name them in bodies).
ALTER TYPE "JournalSourceType" ADD VALUE 'YEAR_END';
ALTER TYPE "JournalSourceType" ADD VALUE 'ADJUSTMENT';
ALTER TYPE "JournalSourceType" ADD VALUE 'DEPRECIATION';
ALTER TYPE "JournalSourceType" ADD VALUE 'GRANT_RELEASE';

-- CreateTable
CREATE TABLE "financial_years" (
    "id" TEXT NOT NULL,
    "start" DATE NOT NULL,
    "end" DATE NOT NULL,
    "status" "FinancialYearStatus" NOT NULL DEFAULT 'OPEN',
    "closedAt" TIMESTAMP(3),
    "closedById" TEXT,
    "closingJournalId" TEXT,
    "checklist" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "financial_years_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "year_end_acknowledgements" (
    "id" TEXT NOT NULL,
    "yearId" TEXT NOT NULL,
    "checkKey" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "acknowledgedById" TEXT,
    "acknowledgedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "year_end_acknowledgements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fixed_assets" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "assetAccountId" TEXT NOT NULL,
    "depreciationAccountId" TEXT NOT NULL,
    "cost" DECIMAL(14,2) NOT NULL,
    "acquiredOn" DATE NOT NULL,
    "billLineId" TEXT,
    "method" "DepreciationMethod" NOT NULL,
    "usefulLifeMonths" INTEGER,
    "ratePct" DECIMAL(5,2),
    "residual" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "disposedOn" DATE,
    "disposalProceeds" DECIMAL(14,2),
    "disposalJournalId" TEXT,
    "notes" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fixed_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "grant_release_schedules" (
    "id" TEXT NOT NULL,
    "fundingRecordId" TEXT NOT NULL,
    "basis" "GrantReleaseBasis" NOT NULL,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "grant_release_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rd_cost_tags" (
    "journalLineId" TEXT NOT NULL,
    "category" "RdCostCategory" NOT NULL,
    "percent" INTEGER NOT NULL,
    "rdProjectId" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rd_cost_tags_pkey" PRIMARY KEY ("journalLineId")
);

-- CreateIndex
CREATE UNIQUE INDEX "financial_years_start_key" ON "financial_years"("start");

-- CreateIndex
CREATE UNIQUE INDEX "financial_years_end_key" ON "financial_years"("end");

-- CreateIndex
CREATE UNIQUE INDEX "financial_years_closingJournalId_key" ON "financial_years"("closingJournalId");

-- CreateIndex
CREATE UNIQUE INDEX "year_end_acknowledgements_yearId_checkKey_key" ON "year_end_acknowledgements"("yearId", "checkKey");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_billLineId_key" ON "fixed_assets"("billLineId");

-- CreateIndex
CREATE UNIQUE INDEX "fixed_assets_disposalJournalId_key" ON "fixed_assets"("disposalJournalId");

-- CreateIndex
CREATE INDEX "fixed_assets_acquiredOn_idx" ON "fixed_assets"("acquiredOn");

-- CreateIndex
CREATE UNIQUE INDEX "grant_release_schedules_fundingRecordId_key" ON "grant_release_schedules"("fundingRecordId");

-- CreateIndex
CREATE INDEX "rd_cost_tags_rdProjectId_idx" ON "rd_cost_tags"("rdProjectId");

-- AddForeignKey
ALTER TABLE "financial_years" ADD CONSTRAINT "financial_years_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_years" ADD CONSTRAINT "financial_years_closingJournalId_fkey" FOREIGN KEY ("closingJournalId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "year_end_acknowledgements" ADD CONSTRAINT "year_end_acknowledgements_yearId_fkey" FOREIGN KEY ("yearId") REFERENCES "financial_years"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "year_end_acknowledgements" ADD CONSTRAINT "year_end_acknowledgements_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_assetAccountId_fkey" FOREIGN KEY ("assetAccountId") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_depreciationAccountId_fkey" FOREIGN KEY ("depreciationAccountId") REFERENCES "ledger_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_billLineId_fkey" FOREIGN KEY ("billLineId") REFERENCES "bill_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_disposalJournalId_fkey" FOREIGN KEY ("disposalJournalId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grant_release_schedules" ADD CONSTRAINT "grant_release_schedules_fundingRecordId_fkey" FOREIGN KEY ("fundingRecordId") REFERENCES "funding_records"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rd_cost_tags" ADD CONSTRAINT "rd_cost_tags_journalLineId_fkey" FOREIGN KEY ("journalLineId") REFERENCES "journal_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;



-- ─── Shape rules ───────────────────────────────────────────────────────────
ALTER TABLE "financial_years"
  ADD CONSTRAINT "financial_years_dates_check" CHECK ("end" > "start" AND "end" < "start" + INTERVAL '13 months'),
  ADD CONSTRAINT "financial_years_closed_check" CHECK (
    ("status" = 'CLOSED' AND "closedAt" IS NOT NULL AND "checklist" IS NOT NULL)
    OR ("status" = 'OPEN' AND "closedAt" IS NULL AND "closingJournalId" IS NULL)
  );

ALTER TABLE "year_end_acknowledgements"
  ADD CONSTRAINT "year_end_acknowledgements_key_check" CHECK ("checkKey" ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD CONSTRAINT "year_end_acknowledgements_note_check" CHECK (length(btrim("note")) BETWEEN 1 AND 2000);

ALTER TABLE "fixed_assets"
  ADD CONSTRAINT "fixed_assets_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 200),
  ADD CONSTRAINT "fixed_assets_accounts_check" CHECK ("assetAccountId" <> "depreciationAccountId"),
  ADD CONSTRAINT "fixed_assets_cost_check" CHECK ("cost" > 0 AND "residual" >= 0 AND "residual" < "cost"),
  ADD CONSTRAINT "fixed_assets_method_check" CHECK (
    CASE "method"
      -- COALESCE: a comparison with NULL is NULL, which a CHECK lets through.
      WHEN 'STRAIGHT_LINE' THEN COALESCE("usefulLifeMonths" BETWEEN 1 AND 1200, false) AND "ratePct" IS NULL
      WHEN 'REDUCING_BALANCE' THEN COALESCE("ratePct" > 0 AND "ratePct" <= 100, false) AND "usefulLifeMonths" IS NULL
    END
  ),
  ADD CONSTRAINT "fixed_assets_disposal_check" CHECK (
    ("disposedOn" IS NULL AND "disposalProceeds" IS NULL AND "disposalJournalId" IS NULL)
    OR ("disposedOn" IS NOT NULL AND "disposedOn" >= "acquiredOn" AND COALESCE("disposalProceeds" >= 0, false))
  );

ALTER TABLE "grant_release_schedules"
  ADD CONSTRAINT "grant_release_schedules_dates_check" CHECK ("endsOn" >= "startsOn");

ALTER TABLE "rd_cost_tags"
  ADD CONSTRAINT "rd_cost_tags_percent_check" CHECK ("percent" BETWEEN 1 AND 100);

-- ─── Financial years: no overlap, fixed dates, closed means frozen ─────────
CREATE FUNCTION "financial_years_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'CLOSED' THEN
      RAISE EXCEPTION 'A closed financial year cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW."start" <> OLD."start" OR NEW."end" <> OLD."end" THEN
      RAISE EXCEPTION 'A financial year''s dates cannot change' USING ERRCODE = 'check_violation';
    END IF;
    -- A closed year changes only by being reopened.
    IF OLD."status" = 'CLOSED' AND NEW."status" <> 'OPEN' THEN
      RAISE EXCEPTION 'A closed financial year cannot be changed; reopen it first' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Serialise new years so two inserts cannot both miss each other.
  LOCK TABLE "financial_years" IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM "financial_years"
    WHERE "id" <> NEW."id" AND "start" <= NEW."end" AND "end" >= NEW."start"
  ) THEN
    RAISE EXCEPTION 'Financial years cannot overlap' USING ERRCODE = 'exclusion_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "financial_years_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "financial_years"
  FOR EACH ROW EXECUTE FUNCTION "financial_years_guard"();

-- ─── Acknowledgements: frozen with their year ──────────────────────────────
CREATE FUNCTION "year_end_acknowledgements_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  year_id TEXT := CASE WHEN TG_OP = 'DELETE' THEN OLD."yearId" ELSE NEW."yearId" END;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."yearId" <> OLD."yearId" THEN
    RAISE EXCEPTION 'An acknowledgement cannot move to another year' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (SELECT 1 FROM "financial_years" WHERE "id" = year_id AND "status" = 'CLOSED') THEN
    RAISE EXCEPTION 'The year is closed: its checklist cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER "year_end_acknowledgements_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "year_end_acknowledgements"
  FOR EACH ROW EXECUTE FUNCTION "year_end_acknowledgements_guard"();

-- ─── Fixed assets: kept once a depreciation run has covered them ───────────
CREATE FUNCTION "fixed_assets_no_delete"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "journal_entries" e
    WHERE e."sourceType" = 'DEPRECIATION' AND e."status" = 'POSTED' AND e."date" >= OLD."acquiredOn"
      AND NOT EXISTS (SELECT 1 FROM "journal_entries" r WHERE r."reversesId" = e."id")
  ) OR OLD."disposalJournalId" IS NOT NULL THEN
    RAISE EXCEPTION 'A fixed asset with depreciation or a disposal posted is archived, never deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "fixed_assets_no_delete"
  BEFORE DELETE ON "fixed_assets"
  FOR EACH ROW EXECUTE FUNCTION "fixed_assets_no_delete"();

-- ─── R&D tags: posted lines only, frozen once the line's year is closed ────
CREATE FUNCTION "rd_cost_tags_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  line_id TEXT := CASE WHEN TG_OP = 'DELETE' THEN OLD."journalLineId" ELSE NEW."journalLineId" END;
  entry RECORD;
BEGIN
  SELECT e."status", e."date" INTO entry
  FROM "journal_lines" l JOIN "journal_entries" e ON e."id" = l."entryId"
  WHERE l."id" = line_id;

  IF TG_OP <> 'DELETE' AND entry."status" <> 'POSTED' THEN
    RAISE EXCEPTION 'Only a posted journal line can be tagged as R&D' USING ERRCODE = 'check_violation';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "financial_years"
    WHERE "status" = 'CLOSED' AND entry."date" BETWEEN "start" AND "end"
  ) THEN
    RAISE EXCEPTION 'The line''s financial year is closed: its R&D tag cannot change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER "rd_cost_tags_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "rd_cost_tags"
  FOR EACH ROW EXECUTE FUNCTION "rd_cost_tags_guard"();
