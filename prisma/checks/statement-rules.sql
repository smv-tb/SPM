-- Exercises the database-level rules added with bank statements: bank
-- account details are digits and book to a live 12xx account, a company
-- credit card holds its last four digits only and books to a 20xx liability
-- account, neither can turn into the other, a statement
-- line is the bank's record — never edited, only marked reconciled, removed
-- only while unreconciled — the same line cannot be held twice, and an
-- import is kept on record when undone.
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

-- ── Fixtures ────────────────────────────────────────────────────────────────
-- Unmatch first, as its own transaction, so the balance check at commit
-- finds the reconciliation gone rather than half-emptied.
BEGIN;
UPDATE statement_lines SET "reconciliationId" = NULL, "reconciledAt" = NULL WHERE "bankAccountId" = 'stc-bank';
DELETE FROM bank_reconciliations WHERE "bankAccountId" = 'stc-bank';
COMMIT;
-- Then the guards are lifted for the fixtures only, and come back even if a
-- statement fails (ALTER TABLE is transactional).
BEGIN;
ALTER TABLE statement_lines DISABLE TRIGGER "statement_lines_guard";
ALTER TABLE statement_imports DISABLE TRIGGER "statement_imports_guard";
DELETE FROM statement_lines WHERE "bankAccountId" = 'stc-bank';
DELETE FROM statement_imports WHERE "bankAccountId" = 'stc-bank';
ALTER TABLE statement_lines ENABLE TRIGGER "statement_lines_guard";
ALTER TABLE statement_imports ENABLE TRIGGER "statement_imports_guard";
COMMIT;
DELETE FROM bank_accounts WHERE id LIKE 'stc-%';
INSERT INTO ledger_accounts (id, code, name, type, "updatedAt")
SELECT 'stc-ledger', min(c)::text, 'Statement rules check', 'ASSET', now()
  FROM generate_series(1220, 1299) c
 WHERE c::text NOT IN (SELECT code FROM ledger_accounts)
ON CONFLICT (id) DO NOTHING;

-- ── Bank accounts ───────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
    VALUES ('stc-dashes', 'Lloyds', 'stc-ledger', '30-99-50', '12345678', now())$$,
  'bank account: the sort code is stored as six digits');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
    VALUES ('stc-short', 'Lloyds', 'stc-ledger', '309950', '1234567', now())$$,
  'bank account: the account number is eight digits');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
           VALUES ('stc-debtors', 'Lloyds', %L, '309950', '12345678', now())$$,
         (SELECT id FROM ledger_accounts WHERE code = '1100')),
  'bank account: books to a 12xx account, not trade debtors');
SELECT pg_temp.expect_ok(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
    VALUES ('stc-bank', 'Lloyds business', 'stc-ledger', '309950', '99887766', now())$$,
  'bank account: a Lloyds account on a 12xx ledger account');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
    VALUES ('stc-twice', 'Again', (SELECT id FROM ledger_accounts WHERE code = '1210'), '309950', '99887766', now())$$,
  'bank account: the same sort code and number only once');

-- ── Credit cards ────────────────────────────────────────────────────────────
INSERT INTO ledger_accounts (id, code, name, type, "updatedAt")
SELECT 'stc-card-ledger', min(c)::text, 'Statement rules check card', 'LIABILITY', now()
  FROM generate_series(2060, 2099) c
 WHERE c::text NOT IN (SELECT code FROM ledger_accounts)
ON CONFLICT (id) DO NOTHING;
SELECT pg_temp.expect_eq(
  (SELECT count(*) FROM ledger_accounts WHERE code = '2050' AND type = 'LIABILITY' AND NOT "isArchived"), 1::bigint,
  'card: 2050 Company credit card is seeded for the first card');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "updatedAt")
    VALUES ('stc-card-nodigits', 'Card', 'CREDIT_CARD', 'stc-card-ledger', now())$$,
  'card: needs its last four digits');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "cardLastFour", "updatedAt")
    VALUES ('stc-card-pan', 'Card', 'CREDIT_CARD', 'stc-card-ledger', '4111111111111111', now())$$,
  'card: a whole card number is refused, only four digits are held');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "sortCode", "accountNumber", "cardLastFour", "updatedAt")
    VALUES ('stc-card-sort', 'Card', 'CREDIT_CARD', 'stc-card-ledger', '309950', '12345678', '4242', now())$$,
  'card: has no sort code or account number');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "cardLastFour", "updatedAt")
    VALUES ('stc-card-asset', 'Card', 'CREDIT_CARD', (SELECT id FROM ledger_accounts WHERE code = '1210'), '4242', now())$$,
  'card: books to a 20xx liability account, not a bank account');
SELECT pg_temp.expect_fail(
  format($$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "cardLastFour", "updatedAt")
           VALUES ('stc-card-creditors', 'Card', 'CREDIT_CARD', %L, '4242', now())$$,
         (SELECT id FROM ledger_accounts WHERE code = '2100')),
  'card: not trade creditors either');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "updatedAt")
    VALUES ('stc-bank-liability', 'Lloyds', 'stc-card-ledger', '309950', '11223344', now())$$,
  'bank account: does not book to a credit card account');
SELECT pg_temp.expect_fail(
  $$INSERT INTO bank_accounts (id, name, "ledgerAccountId", "sortCode", "accountNumber", "cardLastFour", "updatedAt")
    VALUES ('stc-bank-digits', 'Lloyds', (SELECT id FROM ledger_accounts WHERE code = '1210'), '309950', '11223344', '4242', now())$$,
  'bank account: carries no card digits');
SELECT pg_temp.expect_ok(
  $$INSERT INTO bank_accounts (id, name, kind, "ledgerAccountId", "cardLastFour", "updatedAt")
    VALUES ('stc-card', 'Company card', 'CREDIT_CARD', 'stc-card-ledger', '4242', now())$$,
  'card: a card on a 20xx liability account');
SELECT pg_temp.expect_fail(
  $$UPDATE bank_accounts SET kind = 'BANK', "sortCode" = '309950', "accountNumber" = '11223344', "cardLastFour" = NULL
     WHERE id = 'stc-card'$$,
  'card: cannot become a bank account');
SELECT pg_temp.expect_fail(
  $$UPDATE bank_accounts SET kind = 'CREDIT_CARD', "sortCode" = NULL, "accountNumber" = NULL, "cardLastFour" = '4242'
     WHERE id = 'stc-bank'$$,
  'bank account: cannot become a card');
SELECT pg_temp.expect_ok(
  $$UPDATE bank_accounts SET "cardLastFour" = '9001' WHERE id = 'stc-card'$$,
  'card: a replacement card changes the digits, nothing else');

-- ── Lines ───────────────────────────────────────────────────────────────────
INSERT INTO statement_imports (id, "bankAccountId", "fileName", "fileHash", encoding, "lineCount", "duplicateCount")
VALUES ('stc-import', 'stc-bank', 'lloyds.csv', repeat('a', 64), 'utf-8', 2, 0);
SELECT pg_temp.expect_ok(
  $$INSERT INTO statement_lines (id, "bankAccountId", "importId", date, type, description, amount, balance, sequence, fingerprint)
    VALUES ('stc-l1', 'stc-bank', 'stc-import', DATE '2026-10-01', 'DD', 'HMRC NDDS', -250.00, 1250.00, 1, repeat('1', 64)),
           ('stc-l2', 'stc-bank', 'stc-import', DATE '2026-10-02', 'FPI', 'ACME FRANK', 1250.00, 2500.00, 2, repeat('2', 64))$$,
  'line: money out negative, money in positive');
SELECT pg_temp.expect_fail(
  $$INSERT INTO statement_lines (id, "bankAccountId", "importId", date, description, amount, sequence, fingerprint)
    VALUES ('stc-zero', 'stc-bank', 'stc-import', DATE '2026-10-03', 'NOTHING', 0, 3, repeat('3', 64))$$,
  'line: a zero amount is not a transaction');
SELECT pg_temp.expect_fail(
  $$INSERT INTO statement_lines (id, "bankAccountId", "importId", date, description, amount, sequence, fingerprint)
    VALUES ('stc-dup', 'stc-bank', 'stc-import', DATE '2026-10-01', 'HMRC NDDS', -250.00, 3, repeat('1', 64))$$,
  'line: the same fingerprint twice on one account is refused');
SELECT pg_temp.expect_fail(
  $$INSERT INTO statement_lines (id, "bankAccountId", "importId", date, description, amount, sequence, fingerprint)
    VALUES ('stc-badfp', 'stc-bank', 'stc-import', DATE '2026-10-03', 'X', 1, 3, 'not-a-hash')$$,
  'line: the fingerprint is a SHA-256');
SELECT pg_temp.expect_fail(
  $$UPDATE statement_lines SET amount = -25.00 WHERE id = 'stc-l1'$$,
  'line: what the bank said is not edited');
SELECT pg_temp.expect_fail(
  $$UPDATE statement_lines SET description = 'TIDIED' WHERE id = 'stc-l1'$$,
  'line: not even the description');
SELECT pg_temp.expect_fail(
  $$UPDATE statement_lines SET "reconciledAt" = now() WHERE id = 'stc-l1'$$,
  'line: is marked reconciled only through a reconciliation');
-- A journal for the HMRC line, and a reconciliation joining the two: written
-- in one statement, so the balance check at commit sees both sides.
CREATE TEMP TABLE rec AS
  SELECT 'stc-journal-' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS jid;
INSERT INTO journal_entries (id, date, memo, status, "sourceType", "sourceId", "updatedAt")
SELECT jid, DATE '2026-10-01', 'HMRC', 'DRAFT', 'SYSTEM', 'stc-check:' || jid, now() FROM rec;
INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
SELECT jid || '-1', jid, 1, (SELECT id FROM ledger_accounts WHERE type = 'EXPENSE' ORDER BY code LIMIT 1), 250, 0 FROM rec
UNION ALL SELECT jid || '-2', jid, 2, 'stc-ledger', 0, 250 FROM rec;
UPDATE journal_entries SET status = 'POSTED', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries)
 WHERE id = (SELECT jid FROM rec);
UPDATE company_settings
   SET "nextJournalNumber" = GREATEST("nextJournalNumber", (SELECT MAX(number) + 1 FROM journal_entries));
SELECT pg_temp.expect_ok(
  format($$INSERT INTO bank_reconciliations (id, "bankAccountId") VALUES ('stc-rec', 'stc-bank');
           INSERT INTO reconciled_journal_lines ("journalLineId", "reconciliationId") VALUES (%L, 'stc-rec');
           UPDATE statement_lines SET "reconciliationId" = 'stc-rec', "reconciledAt" = now() WHERE id = 'stc-l1'$$,
         (SELECT jid || '-2' FROM rec)),
  'line: reconciliation may mark it');
SELECT pg_temp.expect_fail(
  $$DELETE FROM statement_lines WHERE id = 'stc-l1'$$,
  'line: a reconciled line cannot be removed');
SELECT pg_temp.expect_ok(
  $$DELETE FROM statement_lines WHERE id = 'stc-l2'$$,
  'line: an unreconciled one can, with its import');

-- ── Imports ─────────────────────────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE statement_imports SET status = 'UNDONE', "undoneAt" = now() WHERE id = 'stc-import'$$,
  'import: cannot be marked undone while it still has lines');
SELECT pg_temp.expect_fail(
  $$UPDATE statement_imports SET "lineCount" = 99 WHERE id = 'stc-import'$$,
  'import: its record is not edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM statement_imports WHERE id = 'stc-import'$$,
  'import: is never deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE statement_imports SET status = 'UNDONE' WHERE id = 'stc-import'$$,
  'import: undone needs the time it was undone');

-- ── Clean up so the check is re-runnable ────────────────────────────────────
-- Unmatch first, as its own transaction, so the balance check at commit
-- finds the reconciliation gone rather than half-emptied.
BEGIN;
UPDATE statement_lines SET "reconciliationId" = NULL, "reconciledAt" = NULL WHERE "bankAccountId" = 'stc-bank';
DELETE FROM bank_reconciliations WHERE "bankAccountId" = 'stc-bank';
COMMIT;
-- Then the guards are lifted for the fixtures only, and come back even if a
-- statement fails (ALTER TABLE is transactional).
BEGIN;
ALTER TABLE statement_lines DISABLE TRIGGER "statement_lines_guard";
ALTER TABLE statement_imports DISABLE TRIGGER "statement_imports_guard";
DELETE FROM statement_lines WHERE "bankAccountId" = 'stc-bank';
DELETE FROM statement_imports WHERE "bankAccountId" = 'stc-bank';
ALTER TABLE statement_lines ENABLE TRIGGER "statement_lines_guard";
ALTER TABLE statement_imports ENABLE TRIGGER "statement_imports_guard";
COMMIT;
DELETE FROM bank_accounts WHERE id LIKE 'stc-%';
-- The ledger account stays when the journal posted to it does: posted
-- journals are never deleted. It is reused on the next run.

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
    RAISE EXCEPTION '% statement rule check(s) failed', failed;
  END IF;
END $$;
