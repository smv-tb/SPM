-- VAT returns (roadmap 7.2). A filed return keeps the nine boxes as they were
-- sent and claims the journal lines it counted, so a line posted late into a
-- filed period goes on the next return and a filed return never changes.
-- The rules repeat src/lib/accounting/vat-returns.ts where no code path can
-- get around them.

-- CreateTable
CREATE TABLE "vat_returns" (
    "id" TEXT NOT NULL,
    "periodStart" DATE NOT NULL,
    "periodEnd" DATE NOT NULL,
    "box1" DECIMAL(14,2) NOT NULL,
    "box2" DECIMAL(14,2) NOT NULL,
    "box3" DECIMAL(14,2) NOT NULL,
    "box4" DECIMAL(14,2) NOT NULL,
    "box5" DECIMAL(14,2) NOT NULL,
    "box6" DECIMAL(14,2) NOT NULL,
    "box7" DECIMAL(14,2) NOT NULL,
    "box8" DECIMAL(14,2) NOT NULL,
    "box9" DECIMAL(14,2) NOT NULL,
    "reference" TEXT,
    "filedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "filedById" TEXT,
    "filedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vat_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vat_return_lines" (
    "journalLineId" TEXT NOT NULL,
    "returnId" TEXT NOT NULL,

    CONSTRAINT "vat_return_lines_pkey" PRIMARY KEY ("journalLineId")
);

-- CreateIndex
CREATE INDEX "vat_returns_periodEnd_idx" ON "vat_returns"("periodEnd");

-- CreateIndex
CREATE INDEX "vat_return_lines_returnId_idx" ON "vat_return_lines"("returnId");

-- AddForeignKey
ALTER TABLE "vat_return_lines" ADD CONSTRAINT "vat_return_lines_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "vat_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vat_return_lines" ADD CONSTRAINT "vat_return_lines_journalLineId_fkey" FOREIGN KEY ("journalLineId") REFERENCES "journal_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─── VAT return rules ──────────────────────────────────────────────────────

-- The boxes add up the way HMRC's form does, and 6-9 are whole pounds.
ALTER TABLE "vat_returns"
  ADD CONSTRAINT "vat_returns_period_check" CHECK ("periodStart" <= "periodEnd"),
  ADD CONSTRAINT "vat_returns_boxes_check" CHECK (
    "box3" = "box1" + "box2"
    AND "box5" = "box3" - "box4"
    AND "box6" = trunc("box6") AND "box7" = trunc("box7")
    AND "box8" = trunc("box8") AND "box9" = trunc("box9")
  );

-- Filed is final: corrections go on a later return, as HMRC expects.
CREATE FUNCTION "vat_returns_immutable"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A filed VAT return cannot be changed or removed; correct it on the next return';
END;
$$;

CREATE TRIGGER "vat_returns_immutable"
  BEFORE UPDATE OR DELETE ON "vat_returns"
  FOR EACH ROW EXECUTE FUNCTION "vat_returns_immutable"();

CREATE TRIGGER "vat_return_lines_immutable"
  BEFORE UPDATE OR DELETE ON "vat_return_lines"
  FOR EACH ROW EXECUTE FUNCTION "vat_returns_immutable"();

-- Returns follow one another: each starts after every earlier one has ended.
-- The advisory lock queues two filings racing each other (no table privilege
-- needed, so the app role can take it).
CREATE FUNCTION "vat_returns_sequence_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  last_end date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('vat_returns'));
  SELECT max("periodEnd") INTO last_end FROM "vat_returns";
  IF last_end IS NOT NULL AND NEW."periodStart" <= last_end THEN
    RAISE EXCEPTION 'A VAT return has already been filed up to %; the next one must start after it', last_end;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "vat_returns_sequence_guard"
  BEFORE INSERT ON "vat_returns"
  FOR EACH ROW EXECUTE FUNCTION "vat_returns_sequence_guard"();

-- A return may only count posted lines that carry a VAT code and are dated on
-- or before its period end (earlier ones are lines posted late into a period
-- already filed).
CREATE FUNCTION "vat_return_lines_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  period_end date;
  line_date date;
  line_status text;
  line_code text;
BEGIN
  SELECT "periodEnd" INTO period_end FROM "vat_returns" WHERE "id" = NEW."returnId";
  SELECT e."date", e."status"::text, l."vatCode" INTO line_date, line_status, line_code
    FROM "journal_lines" l JOIN "journal_entries" e ON e."id" = l."entryId"
   WHERE l."id" = NEW."journalLineId";
  IF line_status IS DISTINCT FROM 'POSTED' THEN
    RAISE EXCEPTION 'A VAT return can only count posted journal lines';
  END IF;
  IF line_code IS NULL THEN
    RAISE EXCEPTION 'A VAT return can only count lines that carry a VAT code';
  END IF;
  IF line_date > period_end THEN
    RAISE EXCEPTION 'A journal line dated % is after the return''s period, which ends %', line_date, period_end;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "vat_return_lines_guard"
  BEFORE INSERT ON "vat_return_lines"
  FOR EACH ROW EXECUTE FUNCTION "vat_return_lines_guard"();
