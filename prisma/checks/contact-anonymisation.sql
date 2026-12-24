-- Exercises the privacy rules of the contact_anonymisation migration (S3.6):
-- retention date arithmetic, what blocks anonymising, that the frozen customer
-- snapshot on approved documents can be scrubbed only through anonymise_contact
-- and only past the retention period, and that nothing else about the document moves.
\set ON_ERROR_STOP on
SET client_min_messages TO WARNING;

CREATE TEMP TABLE results (label text, outcome text);

CREATE FUNCTION pg_temp.expect_fail(stmt text, label text, needle text DEFAULT '') RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  BEGIN
    EXECUTE stmt;
    INSERT INTO results VALUES (label, 'FAIL — statement was allowed');
  EXCEPTION WHEN others THEN
    IF position(needle IN SQLERRM) > 0 THEN
      INSERT INTO results VALUES (label, 'pass');
    ELSE
      INSERT INTO results VALUES (label, 'FAIL — wrong error: ' || SQLERRM);
    END IF;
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

-- ── Fixtures (cleared first: the guards refuse ordinary deletes) ─────────────
BEGIN;
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines DISABLE TRIGGER "invoice_lines_guard";
DELETE FROM invoice_lines WHERE "invoiceId" LIKE 'privc-%';
DELETE FROM invoices WHERE id LIKE 'privc-%';
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
ALTER TABLE invoice_lines ENABLE TRIGGER "invoice_lines_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'privc-%';

-- The financial year is April to March for these checks.
UPDATE company_settings SET "yearStartMonth" = 4, "yearStartDay" = 1 WHERE id = 'default';

INSERT INTO contacts (id, name, email, phone, "taxId", "billingAddress", notes, "updatedAt") VALUES
  ('privc-old',    'Old Customer Ltd',    'old@example.com',    '0191 000 0001', 'GB111', E'1 Old Street\nLeeds',    'asked for net 30', now()),
  ('privc-recent', 'Recent Customer Ltd', 'recent@example.com', '0191 000 0002', 'GB222', E'2 New Street\nYork',      NULL, now()),
  ('privc-open',   'Open Customer Ltd',   'open@example.com',   NULL,            NULL,    NULL,                      NULL, now()),
  ('privc-none',   'Never Billed Ltd',    'none@example.com',   NULL,            NULL,    NULL,                      NULL, now()),
  ('privc-edge',   'Edge Customer Ltd',   'edge@example.com',   NULL,            NULL,    NULL,                      NULL, now());

-- Imported history arrives already finished.
INSERT INTO invoices (id, "contactId", "issueDate", "dueDate", "billToName", "billToAddress", "taxId", notes, status, number, "isImported", "updatedAt") VALUES
  ('privc-inv-old',    'privc-old',    DATE '2018-06-01', DATE '2018-06-01', 'Old Customer Ltd',    E'1 Old Street\nLeeds', 'GB111', 'chased twice', 'PAID', 'PRIVC1', true, now()),
  ('privc-inv-recent', 'privc-recent', DATE '2024-06-01', DATE '2024-06-01', 'Recent Customer Ltd', E'2 New Street\nYork',  'GB222', NULL,           'PAID', 'PRIVC2', true, now()),
  ('privc-inv-open',   'privc-open',   DATE '2018-06-01', DATE '2018-06-01', 'Open Customer Ltd',   NULL,                   NULL,    NULL,           'SENT', 'PRIVC3', true, now()),
  -- 1 April 2020 is the first day of FY2020/21: its records are kept to 31 March 2027, which is still ahead.
  ('privc-inv-edge',   'privc-edge',   DATE '2020-04-01', DATE '2020-04-01', 'Edge Customer Ltd',   NULL,                   NULL,    NULL,           'PAID', 'PRIVC4', true, now());

-- ── Retention date: six years after the end of the financial year ───────────
SELECT pg_temp.expect_eq("contact_retention_until"('privc-old'), DATE '2025-03-31',
  'retention: June 2018 is in FY2018/19, which ends 31 Mar 2019, so records are kept to 31 Mar 2025');
SELECT pg_temp.expect_eq("contact_retention_until"('privc-edge'), DATE '2027-03-31',
  'retention: 1 Apr 2020 starts FY2020/21, kept to 31 Mar 2027');
SELECT pg_temp.expect_eq("contact_retention_until"('privc-none'), NULL::date,
  'retention: a contact with no documents has no date');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-old'), true, 'retention: past the period and settled is ok');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-recent'), false, 'retention: inside the period is not ok');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-edge'), false, 'retention: the day-after boundary year is still inside');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-open'), false, 'retention: an unpaid invoice holds the contact');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-none'), true, 'retention: no documents is ok');
SELECT pg_temp.expect_eq("contact_retention_ok"('privc-missing'), false, 'retention: no such contact is not ok');

UPDATE company_settings SET "yearStartMonth" = 1, "yearStartDay" = 1 WHERE id = 'default';
SELECT pg_temp.expect_eq("contact_retention_until"('privc-old'), DATE '2024-12-31',
  'retention: a calendar financial year ends 31 Dec 2018, kept to 31 Dec 2024');
UPDATE company_settings SET "yearStartMonth" = 4, "yearStartDay" = 1 WHERE id = 'default';

-- ── The frozen snapshot is frozen ───────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "billToName" = 'Someone Else' WHERE id = 'privc-inv-old'$$,
  'snapshot: cannot be edited directly, even past retention', 'approved');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "billToName" = 'Someone Else' WHERE id = 'privc-inv-recent'$$,
  'snapshot: cannot be edited inside retention', 'approved');

-- The setting alone, set by hand, still does not open a contact that is inside retention.
SELECT pg_temp.expect_fail(
  $$SELECT set_config('smartvie.anonymising', 'privc-recent', false);
    UPDATE invoices SET "billToName" = 'Someone Else' WHERE id = 'privc-inv-recent'$$,
  'snapshot: setting the flag by hand does not unlock a contact inside retention', 'approved');
SELECT set_config('smartvie.anonymising', '', false);

-- ── Refusals from anonymise_contact ─────────────────────────────────────────
SELECT pg_temp.expect_fail($$SELECT anonymise_contact('privc-recent')$$, 'anonymise: refused inside retention', 'CONTACT_RETENTION');
SELECT pg_temp.expect_fail($$SELECT anonymise_contact('privc-edge')$$, 'anonymise: refused one day inside retention', 'CONTACT_RETENTION');
SELECT pg_temp.expect_fail($$SELECT anonymise_contact('privc-open')$$, 'anonymise: refused with an unpaid invoice', 'CONTACT_OPEN_DOCUMENTS');
SELECT pg_temp.expect_fail($$SELECT anonymise_contact('privc-missing')$$, 'anonymise: refused for a missing contact', 'CONTACT_NOT_FOUND');
SELECT pg_temp.expect_eq((SELECT name FROM contacts WHERE id = 'privc-recent'), 'Recent Customer Ltd',
  'anonymise: a refused contact is left untouched');

-- ── The allowed case ────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok($$SELECT anonymise_contact('privc-old')$$, 'anonymise: allowed past retention');
SELECT pg_temp.expect_eq((SELECT name || '|' || COALESCE(email, '-') || '|' || COALESCE(phone, '-') || '|' || COALESCE("taxId", '-')
    || '|' || COALESCE("billingAddress", '-') || '|' || COALESCE(notes, '-') FROM contacts WHERE id = 'privc-old'),
  'Anonymised contact privc-old|-|-|-|-|-', 'anonymise: the contact keeps no personal details');
SELECT pg_temp.expect_eq((SELECT "isArchived" AND "anonymisedAt" IS NOT NULL FROM contacts WHERE id = 'privc-old'), true,
  'anonymise: the contact is archived and stamped');
SELECT pg_temp.expect_eq(
  (SELECT "billToName" || '|' || COALESCE("billToAddress", '-') || '|' || COALESCE("taxId", '-') || '|' || COALESCE(notes, '-')
     FROM invoices WHERE id = 'privc-inv-old'),
  'Anonymised contact|-|-|-', 'anonymise: the customer snapshot on its invoice is scrubbed');
SELECT pg_temp.expect_eq((SELECT number || '|' || status::text || '|' || "issueDate"::text FROM invoices WHERE id = 'privc-inv-old'),
  'PRIVC1|PAID|2018-06-01', 'anonymise: the invoice itself (number, status, date) is untouched');
SELECT pg_temp.expect_fail($$SELECT anonymise_contact('privc-old')$$, 'anonymise: only once', 'CONTACT_ANONYMISED');
SELECT pg_temp.expect_eq(current_setting('smartvie.anonymising', true), '', 'anonymise: the flag does not outlive the call');
SELECT pg_temp.expect_fail(
  $$UPDATE invoices SET "billToName" = 'Someone Else' WHERE id = 'privc-inv-old'$$,
  'snapshot: frozen again afterwards', 'approved');
SELECT pg_temp.expect_ok($$SELECT anonymise_contact('privc-none')$$, 'anonymise: a contact with no documents');

-- ── Clean up ────────────────────────────────────────────────────────────────
BEGIN;
ALTER TABLE invoices DISABLE TRIGGER "invoices_guard";
DELETE FROM invoices WHERE id LIKE 'privc-%';
ALTER TABLE invoices ENABLE TRIGGER "invoices_guard";
COMMIT;
DELETE FROM contacts WHERE id LIKE 'privc-%';

SELECT outcome, label FROM results ORDER BY (outcome = 'pass'), label;
SELECT count(*) FILTER (WHERE outcome = 'pass') AS passed, count(*) FILTER (WHERE outcome <> 'pass') AS failed FROM results;
