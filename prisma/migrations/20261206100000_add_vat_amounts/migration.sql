-- VAT amounts (roadmap 7.2, first part). Each line of an invoice, credit note
-- or bill now carries the VAT it charges, and each document its VAT total;
-- the document total becomes net + VAT. The rules are pure functions in
-- src/lib/accounting/vat-codes.ts (`chargedRateBp`, `lineVatPence`,
-- `supplierVatProblem`); this file repeats them so nothing can bypass them.
-- A unit test reads this file and fails if the rates drift from VAT_CODES.
--
-- Nothing is backfilled: no VAT code has reached production (7.1 shipped
-- together with this). The line checks are NOT VALID so a stray draft from
-- a test database cannot block the deploy; approval refuses a draft whose
-- stored figures differ from its lines, and saving it again fixes them.

-- The rate a document itself charges on a line with this code. Zero with no
-- code, for zero-rated, exempt and outside-scope supplies, and under the
-- reverse charge (the buyer accounts for that VAT; the document shows none).
CREATE FUNCTION "vat_charged_rate"(code text) RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE code
    WHEN 'S20' THEN 0.20
    WHEN 'R5' THEN 0.05
    ELSE 0
  END
$$;

ALTER TABLE "invoices" ADD COLUMN "vatTotal" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "credit_notes" ADD COLUMN "vatTotal" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "bills" ADD COLUMN "vatTotal" DECIMAL(14,2) NOT NULL DEFAULT 0;

ALTER TABLE "invoice_lines" ADD COLUMN "vatAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "credit_note_lines" ADD COLUMN "vatAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "bill_lines" ADD COLUMN "vatAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- The total is what the customer owes (or we owe the supplier): net + VAT.
-- Every existing row has vatTotal 0, so these hold for them too.
ALTER TABLE "invoices" DROP CONSTRAINT "invoices_total_check";
ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_total_check" CHECK ("vatTotal" >= 0 AND "total" = "subtotal" + "vatTotal");

ALTER TABLE "credit_notes" DROP CONSTRAINT "credit_notes_total_check";
ALTER TABLE "credit_notes"
  ADD CONSTRAINT "credit_notes_total_check" CHECK ("vatTotal" >= 0 AND "total" = "subtotal" + "vatTotal");

ALTER TABLE "bills" DROP CONSTRAINT "bills_total_check";
ALTER TABLE "bills"
  ADD CONSTRAINT "bills_total_check" CHECK ("vatTotal" >= 0 AND "total" = "subtotal" + "vatTotal");

-- Sales lines: VAT is net × rate, rounded half away from zero to the penny
-- (numeric round()), exactly as `lineVatPence` works it out.
ALTER TABLE "invoice_lines"
  ADD CONSTRAINT "invoice_lines_vat_amount_check"
    CHECK ("vatAmount" = round("amount" * "vat_charged_rate"("vatCode"), 2)) NOT VALID;

ALTER TABLE "credit_note_lines"
  ADD CONSTRAINT "credit_note_lines_vat_amount_check"
    CHECK ("vatAmount" = round("amount" * "vat_charged_rate"("vatCode"), 2)) NOT VALID;

-- Bill lines record what the supplier charged, which may differ from ours by
-- their rounding: within a penny where the code charges VAT, nothing where it
-- does not (`supplierVatProblem`).
ALTER TABLE "bill_lines"
  ADD CONSTRAINT "bill_lines_vat_amount_check"
    CHECK (
      "vatAmount" >= 0 AND
      CASE WHEN "vat_charged_rate"("vatCode") = 0
        THEN "vatAmount" = 0
        ELSE abs("vatAmount" - round("amount" * "vat_charged_rate"("vatCode"), 2)) <= 0.01
      END
    ) NOT VALID;
