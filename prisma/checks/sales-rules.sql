-- Exercises the database-level rules added by the contacts/products migration
-- against a throwaway cluster: the same rules src/lib/accounting/sales.ts and
-- products.ts apply, enforced where no code path can skip them.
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

-- ── Contacts ────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO contacts (id, name, "billingAddress", "paymentTermsDays", "updatedAt")
    VALUES ('c-frank', 'Acme Frank', E'Saint Nicholas'' Street\nNewcastle upon Tyne NE1 1RF', 0, now())$$,
  'contact: insert with due-on-receipt terms');

SELECT pg_temp.expect_eq(
  (SELECT type::text FROM contacts WHERE id = 'c-frank'), 'CUSTOMER',
  'contact: defaults to customer');

SELECT pg_temp.expect_fail(
  $$INSERT INTO contacts (id, name, "updatedAt") VALUES ('c-blank', '   ', now())$$,
  'contact: blank name refused');

-- The import duplicate this guards against never arrives spelled identically.
SELECT pg_temp.expect_fail(
  $$INSERT INTO contacts (id, name, "updatedAt") VALUES ('c-dup', '  acme frank ', now())$$,
  'contact: duplicate name refused regardless of case and spacing');

SELECT pg_temp.expect_ok(
  $$INSERT INTO contacts (id, name, type, "paymentTermsDays", "updatedAt")
    VALUES ('c-supplier', 'Northern Print', 'SUPPLIER', 30, now())$$,
  'contact: supplier at 30 days');

SELECT pg_temp.expect_fail(
  $$UPDATE contacts SET "paymentTermsDays" = -1 WHERE id = 'c-frank'$$,
  'contact: negative terms refused');

SELECT pg_temp.expect_fail(
  $$UPDATE contacts SET "paymentTermsDays" = 366 WHERE id = 'c-frank'$$,
  'contact: terms over a year refused');

-- ── Products ────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO products (id, code, name, unit, "unitPrice", "updatedAt")
    VALUES ('p-bi', 'SMV0002', 'BI Consultation', 'day', 500.00, now())$$,
  'product: insert INV023''s line item');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, "updatedAt") VALUES ('p-lower', 'smv0003', 'Lowercase', now())$$,
  'product: lowercase code refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, "updatedAt") VALUES ('p-space', 'SMV 0003', 'Spaced', now())$$,
  'product: code with a space refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, "updatedAt") VALUES ('p-dash', '-SMV', 'Leading dash', now())$$,
  'product: code starting with punctuation refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, "updatedAt") VALUES ('p-dup', 'SMV0002', 'Duplicate', now())$$,
  'product: duplicate code refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, "unitPrice", "updatedAt")
    VALUES ('p-neg', 'SMV0004', 'Negative', -1, now())$$,
  'product: negative price refused');

SELECT pg_temp.expect_fail(
  $$INSERT INTO products (id, code, name, unit, "updatedAt")
    VALUES ('p-nounit', 'SMV0005', 'No unit', ' ', now())$$,
  'product: blank unit refused');

-- ── A product's income account must be a live income account ────────────────
SELECT pg_temp.expect_ok(
  format($$UPDATE products SET "incomeAccountId" = %L WHERE id = 'p-bi'$$,
         (SELECT id FROM ledger_accounts WHERE code = '4000')),
  'product: 4000 Sales accepted as the income account');

SELECT pg_temp.expect_fail(
  format($$UPDATE products SET "incomeAccountId" = %L WHERE id = 'p-bi'$$,
         (SELECT id FROM ledger_accounts WHERE code = '1200')),
  'product: bank account refused as an income account');

SELECT pg_temp.expect_fail(
  format($$INSERT INTO products (id, code, name, "incomeAccountId", "updatedAt")
           VALUES ('p-expense', 'SMV0006', 'Wrong side', %L, now())$$,
         (SELECT id FROM ledger_accounts WHERE code = '5000')),
  'product: expense account refused on insert');

-- 4900 Grant income is a system account, so archive a non-system income one.
INSERT INTO ledger_accounts (id, code, name, type, "updatedAt")
VALUES ('acc-archived-income', '4500', 'Retired income line', 'INCOME', now());
UPDATE ledger_accounts SET "isArchived" = true WHERE id = 'acc-archived-income';

SELECT pg_temp.expect_fail(
  $$UPDATE products SET "incomeAccountId" = 'acc-archived-income' WHERE id = 'p-bi'$$,
  'product: archived income account refused');

-- The account a product points at cannot be deleted out from under it.
SELECT pg_temp.expect_fail(
  $$DELETE FROM ledger_accounts WHERE code = '4000'$$,
  'product: income account in use cannot be deleted');

SELECT pg_temp.expect_eq(
  (SELECT "incomeAccountId" FROM products WHERE id = 'p-bi'),
  (SELECT id FROM ledger_accounts WHERE code = '4000'),
  'product: refused updates left the income account as it was');

-- ── Clean up so the check is re-runnable ────────────────────────────────────
DELETE FROM products WHERE id IN ('p-bi', 'p-lower', 'p-space', 'p-dash', 'p-dup', 'p-neg', 'p-nounit', 'p-expense');
DELETE FROM ledger_accounts WHERE id = 'acc-archived-income';
DELETE FROM contacts WHERE id IN ('c-frank', 'c-supplier', 'c-blank', 'c-dup');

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
    RAISE EXCEPTION '% sales rule check(s) failed', failed;
  END IF;
END $$;
