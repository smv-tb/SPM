-- VAT codes (roadmap 7.1). A line's "vatCode" is null or one of the codes in
-- src/lib/accounting/vat-codes.ts; sales documents take sales codes, bills
-- take purchase codes, journal lines any. A unit test reads this file and
-- fails if the lists drift from VAT_CODES.
--
-- NOT VALID: existing rows are not re-checked. Nothing has written a VAT code
-- so far, and a posted line could not be corrected if one had; every row
-- inserted or updated from now on is checked.

ALTER TABLE "invoice_lines"
    ADD CONSTRAINT "invoice_lines_vat_code_check"
    CHECK ("vatCode" IS NULL OR "vatCode" IN ('S20', 'R5', 'Z0', 'EX', 'OS', 'DRC20S')) NOT VALID;

ALTER TABLE "credit_note_lines"
    ADD CONSTRAINT "credit_note_lines_vat_code_check"
    CHECK ("vatCode" IS NULL OR "vatCode" IN ('S20', 'R5', 'Z0', 'EX', 'OS', 'DRC20S')) NOT VALID;

ALTER TABLE "bill_lines"
    ADD CONSTRAINT "bill_lines_vat_code_check"
    CHECK ("vatCode" IS NULL OR "vatCode" IN ('S20', 'R5', 'Z0', 'EX', 'OS', 'DRC20', 'RC20', 'PVA20', 'PVA5')) NOT VALID;

ALTER TABLE "journal_lines"
    ADD CONSTRAINT "journal_lines_vat_code_check"
    CHECK ("vatCode" IS NULL OR "vatCode" IN ('S20', 'R5', 'Z0', 'EX', 'OS', 'DRC20S', 'DRC20', 'RC20', 'PVA20', 'PVA5')) NOT VALID;
