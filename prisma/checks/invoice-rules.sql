-- Exercises the database-level rules added by the sales-invoice migration:
-- line arithmetic, the number/status coupling, and the fact that an approved
-- invoice is a document rather than a row that can still be edited.
\set ON_ERROR_STOP on
SET client_min_messages TO WARNING;

CREATE TEMP TABLE results (label text, outcome text);

CREATE FUNCTION pg_temp.expect_fail(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE stmt;
    INSERT INTO results VALUES (label, 'FAIL — statement was allowed');
  EXCEPTION WHEN others THEN
    INSERT INTO results VALUES (label, 'pass');
  END;
END $fn$;

CREATE FUNCTION pg_temp.expect_ok(stmt text, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE stmt;
    INSERT INTO results VALUES (label, 'pass');
  EXCEPTION WHEN others THEN
    INSERT INTO results VALUES (label, 'FAIL — ' || SQLERRM);
  END;
END $fn$;

CREATE FUNCTION pg_temp.expect_eq(actual anyelement, expected anyelement, label text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF actual IS NOT DISTINCT FROM expected THEN
    INSERT INTO results VALUES (label, 'pass');
  ELSE
    INSERT INTO results VALUES (label, format('FAIL — got %s, expected %s', actual, expected));
  END IF;
END $fn$;

-- ── Seed: a customer to bill ────────────────────────────────────────────────
-- Clear anything a previous, interrupted run left behind: the guards below
-- deliberately refuse ordinary deletes, so lift them for the fixtures only.
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines DISABLE TRIGGER "invoice_lines_guard";
DELETE FROM invoice_lines WHERE "invoiceId" LIKE 'inv-%';
DELETE FROM invoices WHERE id LIKE 'inv-%';
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines ENABLE TRIGGER "invoice_lines_guard";
COMMIT;
DELETE FROM contacts WHERE id = 'inv-check-customer';

INSERT INTO contacts (id, name, "billingAddress", "paymentTermsDays", "updatedAt")
VALUES ('inv-check-customer', 'Invoice Check Ltd', E'1 Test Street\nNewcastle NE1 1AA', 0, now());

-- ── Settings: the numbering fields ──────────────────────────────────────────
SELECT pg_temp.expect_eq(
  (SELECT "invoicePrefix" || "nextInvoiceNumber"::text || '/' || "invoiceNumberPad"::text
     FROM company_settings WHERE id = 'default'),
  'INV1/3',
  'settings: sequence starts at INV001, not at the old tool''s number');
SELECT pg_temp.expect_fail(
  $$UPDATE company_settings SET "nextInvoiceNumber" = 0$$,
  'settings: invoice numbers start at 1');
SELECT pg_temp.expect_fail(
  $$UPDATE company_settings SET "invoicePrefix" = 'inv oice'$$,
  'settings: prefix must be capitals, digits or -');

-- ── Drafts ──────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", "updatedAt")
    VALUES ('inv-draft', 'inv-check-customer', DATE '2026-08-23', DATE '2026-08-23', 'Invoice Check Ltd', now())$$,
  'invoice: a draft is created without a number');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", status, "updatedAt")
    VALUES ('inv-born-approved', 'inv-check-customer', DATE '2026-08-23', DATE '2026-08-23', 'X', 'APPROVED', now())$$,
  'invoice: cannot be created already approved');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", number, "updatedAt")
    VALUES ('inv-numbered-draft', 'inv-check-customer', DATE '2026-08-23', DATE '2026-08-23', 'X', 'INV999', now())$$,
  'invoice: a draft cannot hold a number');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", "updatedAt")
    VALUES ('inv-backwards', 'inv-check-customer', DATE '2026-08-23', DATE '2026-08-01', 'X', now())$$,
  'invoice: due date cannot precede the issue date');

SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "paymentTermsDays" = -1 WHERE id = 'inv-draft'$$,
  'invoice: negative payment terms refused');

-- ── Line arithmetic: INV023's line ──────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-bi', 'inv-draft', 1, 'BI Consultation', 'day', 0.5, 500.00, 250.00)$$,
  'line: 0.5 days at £500.00 is £250.00');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-wrong', 'inv-draft', 2, 'Wrong maths', 'day', 0.5, 500.00, 240.00)$$,
  'line: an amount that is not quantity × price is refused');

SELECT pg_temp.expect_ok(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-round', 'inv-draft', 2, 'Rounds half up', 'hour', 2.5, 0.03, 0.08)$$,
  'line: 2.5 × 3p rounds half away from zero to 8p');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-round-down', 'inv-draft', 3, 'Rounds the wrong way', 'hour', 2.5, 0.03, 0.07)$$,
  'line: rounding down at the half penny is refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-negative', 'inv-draft', 4, 'Negative price', 'day', 1, -5.00, -5.00)$$,
  'line: a negative unit price is refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-nameless', 'inv-draft', 5, '  ', 'day', 1, 5.00, 5.00)$$,
  'line: a nameless line is refused');

-- ── VAT codes (_add_vat_codes) ──────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$UPDATE invoice_lines SET "vatCode" = 'S20', "vatAmount" = 50.00 WHERE id = 'line-bi'$$,
  'vat: a sales line takes a known sales code');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "vatCode" = 'T1' WHERE id = 'line-bi'$$,
  'vat: an unknown code is refused');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "vatCode" = 'RC20' WHERE id = 'line-bi'$$,
  'vat: a purchases-only code is refused on a sales line');
-- ── VAT amounts (_add_vat_amounts) ──────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "vatAmount" = 49.99 WHERE id = 'line-bi'$$,
  'vat amount: a sales line must charge exactly net × rate');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "vatCode" = 'Z0' WHERE id = 'line-bi'$$,
  'vat amount: a zero-rated line cannot keep 20% VAT');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "vatCode" = 'DRC20S' WHERE id = 'line-bi'$$,
  'vat amount: a reverse-charge line charges no VAT');
SELECT pg_temp.expect_ok(
  $$UPDATE invoice_lines SET "vatCode" = 'DRC20S', "vatAmount" = 0 WHERE id = 'line-bi'$$,
  'vat amount: a reverse-charge line with none is fine');
SELECT pg_temp.expect_ok(
  $$UPDATE invoice_lines SET "vatCode" = 'R5', "vatAmount" = 12.50 WHERE id = 'line-bi'$$,
  'vat amount: 5% of 250.00 is 12.50');
SELECT pg_temp.expect_eq(
  (SELECT round(0.13 * "vat_charged_rate"('S20'), 2)), 0.03::numeric,
  'vat amount: half a penny rounds away from zero, as lineVatPence does');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "vatTotal" = 1.00 WHERE id = 'inv-draft'$$,
  'vat amount: the total must be net + VAT');
SELECT pg_temp.expect_ok(
  $$UPDATE invoices SET "vatTotal" = 12.50, "total" = "subtotal" + 12.50 WHERE id = 'inv-draft'$$,
  'vat amount: a total of net + VAT is fine');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "vatTotal" = -1.00, "total" = "subtotal" - 1.00 WHERE id = 'inv-draft'$$,
  'vat amount: VAT on an invoice is never negative');
SELECT pg_temp.expect_ok(
  $$UPDATE invoices SET "vatTotal" = 0, "total" = "subtotal" WHERE id = 'inv-draft'$$,
  'vat amount: back to no VAT');
SELECT pg_temp.expect_ok(
  $$UPDATE invoice_lines SET "vatCode" = NULL, "vatAmount" = 0 WHERE id = 'line-bi'$$,
  'vat: no code is fine');
SELECT pg_temp.expect_eq(
  (SELECT count(*)::int FROM pg_constraint
    WHERE conname IN ('invoice_lines_vat_code_check', 'credit_note_lines_vat_code_check',
                      'bill_lines_vat_code_check', 'journal_lines_vat_code_check')),
  4,
  'vat: every line table carries its VAT code constraint');

SELECT pg_temp.expect_fail(
  format($$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount, "incomeAccountId")
           VALUES ('line-bank', 'inv-draft', 6, 'Wrong account', 'day', 1, 5.00, 5.00, %L)$$,
         (SELECT id FROM ledger_accounts WHERE code = '1200')),
  'line: crediting a bank account instead of income is refused');

-- Drafts stay freely editable.
SELECT pg_temp.expect_ok(
  $$UPDATE invoice_lines SET quantity = 2.5, amount = 1250.00 WHERE id = 'line-bi'$$,
  'draft: its lines can still be changed');
SELECT pg_temp.expect_ok(
  $$DELETE FROM invoice_lines WHERE id = 'line-round'$$,
  'draft: a line can be removed');

-- ── Approved invoices are documents ─────────────────────────────────────────
-- Approval posts Dr trade debtors / Cr sales, and the invoice must carry that
-- journal: the constraint below refuses an approved invoice without one.
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET status = 'APPROVED', number = 'INV000' WHERE id = 'inv-draft'$$,
  'invoice: cannot be approved without a posted journal');

-- Posted journals are never deleted, so each run posts one with a fresh id
-- (and sourceId) rather than colliding with the last run's.
CREATE TEMP TABLE run AS
  SELECT 'inv-journal-' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS jid;
INSERT INTO journal_entries (id, date, memo, status, "sourceType", "sourceId", "updatedAt")
SELECT jid, DATE '2026-08-23', 'Invoice INV001', 'DRAFT', 'SYSTEM', 'invoice-check:' || jid, now() FROM run;
INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
SELECT jid || '-1', jid, 1, (SELECT id FROM ledger_accounts WHERE code = '1100'), 1250.00, 0 FROM run
UNION ALL
SELECT jid || '-2', jid, 2, (SELECT id FROM ledger_accounts WHERE code = '4000'), 0, 1250.00 FROM run;
UPDATE journal_entries
   SET status = 'POSTED', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries)
 WHERE id = (SELECT jid FROM run);
UPDATE company_settings
   SET "nextJournalNumber" = GREATEST("nextJournalNumber", (SELECT MAX(number) + 1 FROM journal_entries));

UPDATE invoices
   SET status = 'APPROVED', number = 'INV001', subtotal = 1250.00, total = 1250.00,
       "journalEntryId" = (SELECT jid FROM run), "approvedAt" = now()
 WHERE id = 'inv-draft';

SELECT pg_temp.expect_eq(
  (SELECT status::text FROM invoices WHERE id = 'inv-draft'), 'APPROVED',
  'invoice: a draft can be approved');

SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET total = 9999.00, subtotal = 9999.00 WHERE id = 'inv-draft'$$,
  'approved: the figures are fixed');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "issueDate" = DATE '2026-01-01' WHERE id = 'inv-draft'$$,
  'approved: the dates are fixed');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "billToName" = 'Someone else' WHERE id = 'inv-draft'$$,
  'approved: the customer is fixed');
SELECT pg_temp.expect_fail(
  $$DELETE FROM invoices WHERE id = 'inv-draft'$$,
  'approved: cannot be deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET "unitPrice" = 1.00, amount = 2.50 WHERE id = 'line-bi'$$,
  'approved: its lines cannot be changed');
SELECT pg_temp.expect_fail(
  $$DELETE FROM invoice_lines WHERE id = 'line-bi'$$,
  'approved: its lines cannot be removed');
SELECT pg_temp.expect_fail(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-late', 'inv-draft', 9, 'Added later', 'day', 1, 5.00, 5.00)$$,
  'approved: no new lines');

-- Being sent, paid or voided still has to be recordable.
SELECT pg_temp.expect_ok(
  $$UPDATE invoices SET status = 'SENT', "sentAt" = now() WHERE id = 'inv-draft'$$,
  'approved: can be marked sent');
SELECT pg_temp.expect_ok(
  $$UPDATE invoices SET status = 'PAID' WHERE id = 'inv-draft'$$,
  'approved: can be marked paid');

-- The number is spent even if the invoice is voided.
SELECT pg_temp.expect_fail(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", status, number, "isImported", "updatedAt")
    VALUES ('inv-clash', 'inv-check-customer', DATE '2026-09-01', DATE '2026-09-01', 'X', 'SENT', 'INV001', true, now())$$,
  'invoice: a number cannot be reused');

-- ── Imported history ────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", status, number, "isImported", subtotal, total, "updatedAt")
    VALUES ('inv-old', 'inv-check-customer', DATE '2026-08-23', DATE '2026-08-23', 'Acme Frank', 'PAID', 'INV023', true, 250.00, 250.00, now())$$,
  'import: an old invoice arrives already paid, keeping its own number');
SELECT pg_temp.expect_ok(
  $$INSERT INTO invoice_lines (id, "invoiceId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('line-old', 'inv-old', 1, 'BI Consultation', 'day', 0.5, 500.00, 250.00)$$,
  'import: its lines can be loaded');
SELECT pg_temp.expect_fail(
  $$UPDATE invoice_lines SET amount = 1.00, "unitPrice" = 2.00, quantity = 0.5 WHERE id = 'line-old'$$,
  'import: but not edited afterwards');

-- ── A customer with invoices cannot be deleted ──────────────────────────────
SELECT pg_temp.expect_fail(
  $$DELETE FROM contacts WHERE id = 'inv-check-customer'$$,
  'contact: one with invoices cannot be deleted');

-- ── Clean up so the check is re-runnable ────────────────────────────────────
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines DISABLE TRIGGER "invoice_lines_guard";
DELETE FROM invoice_lines WHERE "invoiceId" IN ('inv-draft', 'inv-old');
DELETE FROM invoices WHERE id IN ('inv-draft', 'inv-old');
-- The journal stays: posted entries are never deleted, which is the point.
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines ENABLE TRIGGER "invoice_lines_guard";
COMMIT;
DELETE FROM contacts WHERE id = 'inv-check-customer';

-- ── Report ──────────────────────────────────────────────────────────────────
\echo ''
SELECT label, outcome FROM results ORDER BY ctid;
\echo ''
SELECT count(*) FILTER (WHERE outcome = 'pass') AS passed,
       count(*) FILTER (WHERE outcome <> 'pass') AS failed
FROM results;

DO $$
DECLARE failed integer;
BEGIN
  SELECT count(*) INTO failed FROM results WHERE outcome <> 'pass';
  IF failed > 0 THEN
    RAISE EXCEPTION '% invoice rule check(s) failed', failed;
  END IF;
END $$;
