-- Receipts (proof of expense) for journals that have no document of their own:
-- card and bank lines posted straight to a cost, and manual journals. A bill's
-- paperwork stays on the bill (bill_attachments).

-- CreateTable
CREATE TABLE "journal_attachments" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipt_waivers" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receipt_waivers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "journal_attachments_entryId_idx" ON "journal_attachments"("entryId");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_waivers_entryId_key" ON "receipt_waivers"("entryId");

-- AddForeignKey
ALTER TABLE "journal_attachments" ADD CONSTRAINT "journal_attachments_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "journal_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "journal_attachments" ADD CONSTRAINT "journal_attachments_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_waivers" ADD CONSTRAINT "receipt_waivers_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "journal_entries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_waivers" ADD CONSTRAINT "receipt_waivers_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- The same file rules as bill attachments.
ALTER TABLE "journal_attachments"
  ADD CONSTRAINT "journal_attachments_name_check"
    CHECK (length(btrim("fileName")) BETWEEN 1 AND 200),
  ADD CONSTRAINT "journal_attachments_type_check"
    CHECK ("contentType" IN ('application/pdf', 'image/png', 'image/jpeg')),
  ADD CONSTRAINT "journal_attachments_size_check"
    CHECK ("size" = octet_length("data") AND "size" BETWEEN 1 AND 5242880),
  ADD CONSTRAINT "journal_attachments_hash_check"
    CHECK ("sha256" = encode(sha256("data"), 'hex'));

ALTER TABLE "receipt_waivers"
  ADD CONSTRAINT "receipt_waivers_reason_check"
    CHECK (length(btrim("reason")) BETWEEN 1 AND 300);

-- Which journals a receipt may be attached to: not a reversal, and not one a
-- document posted (its paperwork is that document — a bill's goes on the bill).
CREATE FUNCTION "journal_takes_receipts"(p_entry text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT e."sourceType" <> 'REVERSAL'
     AND NOT EXISTS (SELECT 1 FROM "invoices" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "credit_notes" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "customer_payments" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "bills" WHERE "journalEntryId" = p_entry)
     AND NOT EXISTS (SELECT 1 FROM "supplier_payments" WHERE "journalEntryId" = p_entry)
    FROM "journal_entries" e WHERE e."id" = p_entry
$$;

-- A receipt is evidence: never edited. It can be removed while its journal is
-- a draft, or within 24 hours of upload (the service also requires the same
-- person), so a wrong file can be put right. After that it stays.
CREATE FUNCTION "journal_attachments_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry_status "JournalStatus";
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Receipts cannot be changed; remove the file and upload it again';
  END IF;

  SELECT "status" INTO entry_status FROM "journal_entries" WHERE "id" = COALESCE(NEW."entryId", OLD."entryId");

  IF TG_OP = 'INSERT' THEN
    IF NOT COALESCE("journal_takes_receipts"(NEW."entryId"), false) THEN
      RAISE EXCEPTION 'Journal % does not take receipts: it is a reversal, or its paperwork belongs on the document that posted it', NEW."entryId";
    END IF;
    RETURN NEW;
  END IF;

  -- DELETE. No row means a draft journal is being deleted and this cascades.
  IF entry_status IS NULL OR entry_status = 'DRAFT' OR OLD."createdAt" > now() - interval '24 hours' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'This receipt has been kept as evidence for more than 24 hours and cannot be removed';
END;
$$;

CREATE TRIGGER "journal_attachments_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "journal_attachments"
  FOR EACH ROW EXECUTE FUNCTION "journal_attachments_guard"();

-- "No receipt needed" applies to posted journals that take receipts; it is
-- withdrawn by deleting it, never rewritten.
CREATE FUNCTION "receipt_waivers_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'A receipt waiver cannot be changed; withdraw it and record a new one';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "journal_entries" WHERE "id" = NEW."entryId" AND "status" = 'POSTED')
     OR NOT COALESCE("journal_takes_receipts"(NEW."entryId"), false) THEN
    RAISE EXCEPTION 'Only a posted journal that takes receipts can be marked as needing none';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "receipt_waivers_guard"
  BEFORE INSERT OR UPDATE ON "receipt_waivers"
  FOR EACH ROW EXECUTE FUNCTION "receipt_waivers_guard"();
