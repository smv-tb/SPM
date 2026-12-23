-- The paperwork behind money with a connected company: what was agreed about
-- the loan, and the signed agreement itself.

ALTER TABLE "connected_companies"
  ADD COLUMN "loanTerms" TEXT,
  ADD CONSTRAINT "connected_companies_loan_terms_check" CHECK (length("loanTerms") <= 1000);

CREATE TYPE "ConnectedDocumentKind" AS ENUM ('LOAN_AGREEMENT', 'OTHER');

CREATE TABLE "connected_company_documents" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "kind" "ConnectedDocumentKind" NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "uploadedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connected_company_documents_pkey" PRIMARY KEY ("id"),
    -- The same file rules as bill attachments and receipts.
    CONSTRAINT "connected_company_documents_name_check"
      CHECK (length(btrim("fileName")) BETWEEN 1 AND 200),
    CONSTRAINT "connected_company_documents_type_check"
      CHECK ("contentType" IN ('application/pdf', 'image/png', 'image/jpeg')),
    CONSTRAINT "connected_company_documents_size_check"
      CHECK ("size" = octet_length("data") AND "size" BETWEEN 1 AND 5242880),
    CONSTRAINT "connected_company_documents_hash_check"
      CHECK ("sha256" = encode(sha256("data"), 'hex'))
);
CREATE INDEX "connected_company_documents_companyId_idx" ON "connected_company_documents"("companyId");
-- Restrict: a company with paperwork is archived, never deleted.
ALTER TABLE "connected_company_documents" ADD CONSTRAINT "connected_company_documents_companyId_fkey"
  FOREIGN KEY ("companyId") REFERENCES "connected_companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "connected_company_documents" ADD CONSTRAINT "connected_company_documents_uploadedById_fkey"
  FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Evidence: never edited, and removable only within 24 hours of upload (the
-- service also requires the same person), so a wrong file can be put right.
CREATE FUNCTION "connected_company_documents_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Deleting a user clears who uploaded it, and nothing else.
    IF NEW."uploadedById" IS NULL
       AND (NEW."id", NEW."companyId", NEW."kind", NEW."fileName", NEW."contentType", NEW."size", NEW."sha256", NEW."createdAt")
         = (OLD."id", OLD."companyId", OLD."kind", OLD."fileName", OLD."contentType", OLD."size", OLD."sha256", OLD."createdAt") THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'A document cannot be changed; remove the file and upload it again';
  END IF;
  IF OLD."createdAt" > now() - interval '24 hours' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'This document has been kept as evidence for more than 24 hours and cannot be removed';
END;
$$;
CREATE TRIGGER "connected_company_documents_guard"
  BEFORE UPDATE OR DELETE ON "connected_company_documents"
  FOR EACH ROW EXECUTE FUNCTION "connected_company_documents_guard"();
