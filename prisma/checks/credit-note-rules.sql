-- Exercises the database-level rules added by the credit-note migration: the
-- document rules shared with invoices, and the allocation rules — only an
-- approved credit note, only a live invoice of the same customer, never past
-- either total, and allocations released only by voiding the credit note.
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

-- A posted two-line journal, numbered after everything else and with the
-- service's counter moved past it, so later checks can still post.
-- Ids carry the run's timestamp: posted journals are never deleted, so a
-- re-run needs fresh ones.
CREATE FUNCTION pg_temp.post(name text, amount numeric, dr text, cr text) RETURNS text LANGUAGE plpgsql AS $fn$
DECLARE
  jid text := name || '-' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint;
BEGIN
  INSERT INTO journal_entries (id, date, memo, status, "sourceType", "sourceId", "updatedAt")
  VALUES (jid, DATE '2026-06-01', 'credit-note-rules ' || jid, 'DRAFT', 'SYSTEM', 'cn-check:' || jid, now());
  INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit) VALUES
    (jid || '-1', jid, 1, (SELECT id FROM ledger_accounts WHERE code = dr), amount, 0),
    (jid || '-2', jid, 2, (SELECT id FROM ledger_accounts WHERE code = cr), 0, amount);
  UPDATE journal_entries
     SET status = 'POSTED', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries)
   WHERE id = jid;
  UPDATE company_settings
     SET "nextJournalNumber" = GREATEST("nextJournalNumber", (SELECT MAX(number) + 1 FROM journal_entries));
  RETURN jid;
END $fn$;

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- Clear what an interrupted run left behind; the guards refuse ordinary
-- deletes, so they are lifted for the fixtures only.
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE credit_allocations DISABLE TRIGGER "credit_allocations_guard";
ALTER TABLE credit_notes DISABLE TRIGGER "credit_notes_guard";
ALTER TABLE credit_note_lines DISABLE TRIGGER "credit_note_lines_guard";
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
DELETE FROM credit_allocations WHERE "creditNoteId" LIKE 'cnc-%';
DELETE FROM credit_note_lines WHERE "creditNoteId" LIKE 'cnc-%';
DELETE FROM credit_notes WHERE id LIKE 'cnc-%';
DELETE FROM invoices WHERE id LIKE 'cnc-%';
ALTER TABLE credit_allocations ENABLE TRIGGER "credit_allocations_guard";
ALTER TABLE credit_notes ENABLE TRIGGER "credit_notes_guard";
ALTER TABLE credit_note_lines ENABLE TRIGGER "credit_note_lines_guard";
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'cnc-%';

INSERT INTO contacts (id, name, "updatedAt") VALUES
  ('cnc-customer', 'Credit Check Ltd', now()),
  ('cnc-other', 'Someone Else Ltd', now());

-- An approved £1,250 invoice, another customer's, and a draft.
INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", "updatedAt")
VALUES ('cnc-inv', 'cnc-customer', DATE '2026-05-26', DATE '2026-06-25', 'Credit Check Ltd', now()),
       ('cnc-inv-other', 'cnc-other', DATE '2026-05-26', DATE '2026-05-26', 'Someone Else Ltd', now()),
       ('cnc-inv-draft', 'cnc-customer', DATE '2026-05-26', DATE '2026-05-26', 'Credit Check Ltd', now());
UPDATE invoices SET status = 'APPROVED', number = 'CNCHECK-INV1', subtotal = 1250, total = 1250,
       "journalEntryId" = pg_temp.post('cnc-j-inv', 1250, '1100', '4000')
 WHERE id = 'cnc-inv';
UPDATE invoices SET status = 'APPROVED', number = 'CNCHECK-INV2', subtotal = 100, total = 100,
       "journalEntryId" = pg_temp.post('cnc-j-inv-other', 100, '1100', '4000')
 WHERE id = 'cnc-inv-other';

-- ── Settings ────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_eq(
  (SELECT "creditNotePrefix" FROM company_settings WHERE id = 'default'), 'CN',
  'settings: credit notes have their own CN sequence');
SELECT pg_temp.expect_fail(
  $$UPDATE company_settings SET "nextCreditNoteNumber" = 0$$,
  'settings: credit note numbers start at 1');
SELECT pg_temp.expect_fail(
  $$UPDATE company_settings SET "creditNotePrefix" = 'cn '$$,
  'settings: prefix must be capitals, digits or -');

-- ── Drafts ──────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO credit_notes (id, "contactId", "invoiceId", "issueDate", "billToName", "updatedAt")
    VALUES ('cnc-1', 'cnc-customer', 'cnc-inv', DATE '2026-06-01', 'Credit Check Ltd', now())$$,
  'credit note: a draft is raised against an invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_notes (id, "contactId", "issueDate", "billToName", status, number, "updatedAt")
    VALUES ('cnc-born', 'cnc-customer', DATE '2026-06-01', 'X', 'APPROVED', 'CNX', now())$$,
  'credit note: cannot be created already approved');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_notes (id, "contactId", "issueDate", "billToName", number, "updatedAt")
    VALUES ('cnc-numbered', 'cnc-customer', DATE '2026-06-01', 'X', 'CN999', now())$$,
  'credit note: a draft cannot hold a number');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_notes (id, "contactId", "invoiceId", "issueDate", "billToName", "updatedAt")
    VALUES ('cnc-mismatch', 'cnc-other', 'cnc-inv', DATE '2026-06-01', 'X', now())$$,
  'credit note: must be for the invoice''s customer');

SELECT pg_temp.expect_ok(
  $$INSERT INTO credit_note_lines (id, "creditNoteId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('cnc-1-l1', 'cnc-1', 1, 'BI Consultation', 'day', 0.5, 500.00, 250.00)$$,
  'line: half a day at £500.00 is £250.00');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_note_lines (id, "creditNoteId", "lineNumber", name, unit, quantity, "unitPrice", amount)
    VALUES ('cnc-1-bad', 'cnc-1', 2, 'Wrong maths', 'day', 0.5, 500.00, 240.00)$$,
  'line: an amount that is not quantity × price is refused');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO credit_note_lines (id, "creditNoteId", "lineNumber", name, unit, quantity, "unitPrice", amount, "incomeAccountId")
           VALUES ('cnc-1-bank', 'cnc-1', 3, 'Wrong account', 'day', 1, 5.00, 5.00, %L)$$,
         (SELECT id FROM ledger_accounts WHERE code = '1200')),
  'line: debiting a bank account instead of income is refused');
SELECT pg_temp.expect_ok(
  $$UPDATE credit_note_lines SET quantity = 1, amount = 500.00 WHERE id = 'cnc-1-l1'$$,
  'draft: its lines can still be changed');

-- ── Allocation needs an approved credit note ────────────────────────────────
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a0', 'cnc-1', 'cnc-inv', 100, DATE '2026-06-01')$$,
  'allocation: a draft credit note cannot be allocated');

SELECT pg_temp.expect_fail(
  $$UPDATE credit_notes SET status = 'APPROVED', number = 'CNCHECK1' WHERE id = 'cnc-1'$$,
  'credit note: cannot be approved without a posted journal');
UPDATE credit_notes SET status = 'APPROVED', number = 'CNCHECK1', subtotal = 500, total = 500,
       "journalEntryId" = pg_temp.post('cnc-j-1', 500, '4000', '1100'), "approvedAt" = now()
 WHERE id = 'cnc-1';
SELECT pg_temp.expect_eq(
  (SELECT status::text FROM credit_notes WHERE id = 'cnc-1'), 'APPROVED',
  'credit note: a draft can be approved');

-- ── Approved credit notes are documents ─────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE credit_notes SET total = 1, subtotal = 1 WHERE id = 'cnc-1'$$,
  'approved: the figures are fixed');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_notes SET "invoiceId" = NULL WHERE id = 'cnc-1'$$,
  'approved: the invoice it corrects is fixed');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_notes SET status = 'DRAFT', number = NULL WHERE id = 'cnc-1'$$,
  'approved: cannot go back to draft');
SELECT pg_temp.expect_fail(
  $$DELETE FROM credit_notes WHERE id = 'cnc-1'$$,
  'approved: cannot be deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_note_lines SET "unitPrice" = 1, amount = 1 WHERE id = 'cnc-1-l1'$$,
  'approved: its lines cannot be changed');
SELECT pg_temp.expect_ok(
  $$UPDATE credit_notes SET notes = 'Agreed on the phone' WHERE id = 'cnc-1'$$,
  'approved: notes can still be added');

-- ── Allocation limits ───────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a-draft', 'cnc-1', 'cnc-inv-draft', 100, DATE '2026-06-01')$$,
  'allocation: not to a draft invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a-other', 'cnc-1', 'cnc-inv-other', 50, DATE '2026-06-01')$$,
  'allocation: not to another customer''s invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a-zero', 'cnc-1', 'cnc-inv', 0, DATE '2026-06-01')$$,
  'allocation: must be more than zero');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a-big', 'cnc-1', 'cnc-inv', 500.01, DATE '2026-06-01')$$,
  'allocation: not beyond the credit note''s total');
SELECT pg_temp.expect_ok(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a1', 'cnc-1', 'cnc-inv', 300, DATE '2026-06-01')$$,
  'allocation: £300 of the £500 credit to the invoice');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a2', 'cnc-1', 'cnc-inv', 200.01, DATE '2026-06-01')$$,
  'allocation: the second part cannot exceed what is left of the credit');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_allocations SET amount = 1 WHERE id = 'cnc-a1'$$,
  'allocation: cannot be edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM credit_allocations WHERE id = 'cnc-a1'$$,
  'allocation: cannot be removed while the credit note is live');

-- A second, larger credit note cannot push the invoice past its total.
INSERT INTO credit_notes (id, "contactId", "issueDate", "billToName", "updatedAt")
VALUES ('cnc-2', 'cnc-customer', DATE '2026-06-02', 'Credit Check Ltd', now());
UPDATE credit_notes SET status = 'APPROVED', number = 'CNCHECK2', subtotal = 2000, total = 2000,
       "journalEntryId" = pg_temp.post('cnc-j-2', 2000, '4000', '1100')
 WHERE id = 'cnc-2';
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a3', 'cnc-2', 'cnc-inv', 950.01, DATE '2026-06-02')$$,
  'allocation: an invoice cannot be credited past its total');
SELECT pg_temp.expect_ok(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a3', 'cnc-2', 'cnc-inv', 950.00, DATE '2026-06-02')$$,
  'allocation: up to exactly its total is fine');

-- ── Voids ───────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET status = 'VOID' WHERE id = 'cnc-inv'$$,
  'invoice: cannot be voided while credit is allocated to it');

SELECT pg_temp.expect_fail(
  $$UPDATE credit_allocations SET "releasedOn" = DATE '2026-06-03' WHERE id = 'cnc-a3'$$,
  'allocation: cannot be released while the credit note is live');
UPDATE credit_notes SET status = 'VOID' WHERE id = 'cnc-2';
SELECT pg_temp.expect_ok(
  $$UPDATE credit_allocations SET "releasedOn" = DATE '2026-06-03' WHERE "creditNoteId" = 'cnc-2'$$,
  'void: a voided credit note''s allocations are released');
SELECT pg_temp.expect_fail(
  $$DELETE FROM credit_allocations WHERE "creditNoteId" = 'cnc-2'$$,
  'void: but never deleted — they are the history');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_allocations SET "releasedOn" = DATE '2026-06-01' WHERE "creditNoteId" = 'cnc-2'$$,
  'void: a release is not moved afterwards');
SELECT pg_temp.expect_eq(invoice_settled('cnc-inv'), 300.00::numeric,
  'void: the released credit no longer settles the invoice');
SELECT pg_temp.expect_fail(
  $$UPDATE credit_notes SET status = 'APPROVED' WHERE id = 'cnc-2'$$,
  'void: is final');
SELECT pg_temp.expect_fail(
  $$INSERT INTO credit_allocations (id, "creditNoteId", "invoiceId", amount, date)
    VALUES ('cnc-a4', 'cnc-2', 'cnc-inv', 1, DATE '2026-06-02')$$,
  'void: a voided credit note cannot be allocated');
INSERT INTO credit_notes (id, "contactId", "issueDate", "billToName", "updatedAt")
VALUES ('cnc-clash', 'cnc-customer', DATE '2026-06-03', 'Credit Check Ltd', now());
SELECT pg_temp.expect_fail(
  format($$UPDATE credit_notes SET status = 'APPROVED', number = 'CNCHECK2', "journalEntryId" = %L
           WHERE id = 'cnc-clash'$$, pg_temp.post('cnc-j-3', 10, '4000', '1100')),
  'number: a voided credit note''s number stays spent');
SELECT pg_temp.expect_ok(
  format($$UPDATE credit_notes SET status = 'APPROVED', number = 'CNCHECK3', "journalEntryId" = %L
           WHERE id = 'cnc-clash'$$, pg_temp.post('cnc-j-4', 10, '4000', '1100')),
  'number: the same approval with an unused number goes through');

-- ── Clean up so the check is re-runnable ────────────────────────────────────
BEGIN; -- guards come back even if the clean-up fails
ALTER TABLE credit_allocations DISABLE TRIGGER "credit_allocations_guard";
ALTER TABLE credit_notes DISABLE TRIGGER "credit_notes_guard";
ALTER TABLE credit_note_lines DISABLE TRIGGER "credit_note_lines_guard";
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
DELETE FROM credit_allocations WHERE "creditNoteId" LIKE 'cnc-%';
DELETE FROM credit_note_lines WHERE "creditNoteId" LIKE 'cnc-%';
DELETE FROM credit_notes WHERE id LIKE 'cnc-%';
DELETE FROM invoices WHERE id LIKE 'cnc-%';
-- The journals stay: posted entries are never deleted, which is the point.
ALTER TABLE credit_allocations ENABLE TRIGGER "credit_allocations_guard";
ALTER TABLE credit_notes ENABLE TRIGGER "credit_notes_guard";
ALTER TABLE credit_note_lines ENABLE TRIGGER "credit_note_lines_guard";
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'cnc-%';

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
    RAISE EXCEPTION '% credit note rule check(s) failed', failed;
  END IF;
END $$;
