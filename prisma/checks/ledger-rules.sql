-- Exercises the database-level rules added by the general-ledger and audit
-- migrations against a throwaway cluster. Every check states what should
-- happen; the script exits non-zero if any check fails.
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

-- ── Seed ────────────────────────────────────────────────────────────────────
-- 44 from the chart template, plus 2050 Company credit card from the card migration.
SELECT pg_temp.expect_eq((SELECT count(*) FROM ledger_accounts), 50::bigint, 'seed: 50 accounts');
SELECT pg_temp.expect_eq((SELECT count(*) FROM ledger_accounts WHERE "isSystem"), 18::bigint, 'seed: 18 system accounts');
SELECT pg_temp.expect_eq((SELECT count(*) FROM company_settings WHERE id = 'default'), 1::bigint, 'seed: settings row');
SELECT pg_temp.expect_fail(
  $$INSERT INTO company_settings (id, "updatedAt") VALUES ('other', now())$$,
  'settings: only one row allowed');
SELECT pg_temp.expect_fail(
  $$UPDATE company_settings SET "yearStartDay" = 29$$,
  'settings: year start day capped at 28');

-- ── Journal lines: one side only ────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO journal_entries (id, date, memo, status, "sourceType", "updatedAt")
    VALUES ('e-draft', DATE '2026-05-10', 'Draft journal', 'DRAFT', 'MANUAL', now())$$,
  'draft: can be created');
SELECT pg_temp.expect_fail(
  $$INSERT INTO journal_entries (id, number, date, memo, status, "sourceType", "updatedAt")
    VALUES ('e-direct', 99, DATE '2026-05-10', 'Straight to posted', 'POSTED', 'MANUAL', now())$$,
  'entry: cannot be inserted already posted');
SELECT pg_temp.expect_fail(
  $$INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
    VALUES ('l-both', 'e-draft', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), 100, 100)$$,
  'line: cannot be both debit and credit');
SELECT pg_temp.expect_fail(
  $$INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
    VALUES ('l-zero', 'e-draft', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), 0, 0)$$,
  'line: cannot be zero on both sides');
SELECT pg_temp.expect_fail(
  $$INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
    VALUES ('l-neg', 'e-draft', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), -100, 0)$$,
  'line: cannot be negative');

-- ── Posting requires balance ────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit) VALUES
      ('l1', 'e-draft', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), 500.00, 0),
      ('l2', 'e-draft', 2, (SELECT id FROM ledger_accounts WHERE code = '4900'), 0, 499.00)$$,
  'draft: unbalanced lines can be saved while drafting');
SELECT pg_temp.expect_fail(
  $$UPDATE journal_entries SET status = 'POSTED', number = 1 WHERE id = 'e-draft'$$,
  'post: refuses an unbalanced journal');
SELECT pg_temp.expect_ok(
  $$UPDATE journal_lines SET credit = 500.00 WHERE id = 'l2'$$,
  'draft: lines can be corrected');
SELECT pg_temp.expect_fail(
  $$UPDATE journal_entries SET status = 'POSTED' WHERE id = 'e-draft'$$,
  'post: refuses a posted entry with no number');
SELECT pg_temp.expect_ok(
  $$UPDATE journal_entries SET status = 'POSTED', number = 1, "postedAt" = now() WHERE id = 'e-draft'$$,
  'post: accepts a balanced journal');

-- ── Posted entries are immutable ────────────────────────────────────────────
SELECT pg_temp.expect_fail(
  $$UPDATE journal_entries SET memo = 'edited' WHERE id = 'e-draft'$$,
  'posted: entry cannot be edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM journal_entries WHERE id = 'e-draft'$$,
  'posted: entry cannot be deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE journal_lines SET debit = 999 WHERE id = 'l1'$$,
  'posted: line cannot be edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM journal_lines WHERE id = 'l1'$$,
  'posted: line cannot be deleted');
SELECT pg_temp.expect_fail(
  $$INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
    VALUES ('l3', 'e-draft', 3, (SELECT id FROM ledger_accounts WHERE code = '6100'), 10, 0)$$,
  'posted: line cannot be added');
SELECT pg_temp.expect_ok(
  $$UPDATE journal_entries SET "postedById" = NULL WHERE id = 'e-draft'$$,
  'posted: a deleted user id may still be cleared');

-- ── Draft deletion cascades ─────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO journal_entries (id, date, memo, status, "sourceType", "updatedAt")
    VALUES ('e-temp', DATE '2026-05-11', 'Scratch', 'DRAFT', 'MANUAL', now());
    INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit)
    VALUES ('lt', 'e-temp', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), 5, 0);
    DELETE FROM journal_entries WHERE id = 'e-temp'$$,
  'draft: deleting cascades to its lines');

-- ── Lock date ───────────────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$UPDATE company_settings SET "lockDate" = DATE '2026-06-30' WHERE id = 'default'$$,
  'settings: lock date can be set');
SELECT pg_temp.expect_ok(
  $$INSERT INTO journal_entries (id, date, memo, status, "sourceType", "updatedAt")
    VALUES ('e-locked', DATE '2026-06-30', 'In locked period', 'DRAFT', 'MANUAL', now());
    INSERT INTO journal_lines (id, "entryId", "lineNumber", "accountId", debit, credit) VALUES
      ('lk1', 'e-locked', 1, (SELECT id FROM ledger_accounts WHERE code = '1200'), 100, 0),
      ('lk2', 'e-locked', 2, (SELECT id FROM ledger_accounts WHERE code = '4900'), 0, 100)$$,
  'lock: a draft in a locked period can still be saved');
SELECT pg_temp.expect_fail(
  $$UPDATE journal_entries SET status = 'POSTED', number = 2 WHERE id = 'e-locked'$$,
  'lock: posting on the lock date is refused');
SELECT pg_temp.expect_ok(
  $$UPDATE journal_entries SET date = DATE '2026-07-01' WHERE id = 'e-locked';
    UPDATE journal_entries SET status = 'POSTED', number = 2 WHERE id = 'e-locked'$$,
  'lock: posting after the lock date is allowed');

-- ── Chart of accounts ───────────────────────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$UPDATE ledger_accounts SET name = 'Main current account' WHERE code = '1200'$$,
  'account: system account can be renamed');
SELECT pg_temp.expect_fail(
  $$UPDATE ledger_accounts SET "isArchived" = true WHERE code = '1200'$$,
  'account: system account cannot be archived');
SELECT pg_temp.expect_fail(
  $$UPDATE ledger_accounts SET code = '1299' WHERE code = '1200'$$,
  'account: system account cannot be recoded');
SELECT pg_temp.expect_fail(
  $$DELETE FROM ledger_accounts WHERE code = '1200'$$,
  'account: system account cannot be deleted');
SELECT pg_temp.expect_fail(
  $$UPDATE ledger_accounts SET type = 'EXPENSE' WHERE code = '4900'$$,
  'account: account with postings cannot change type');
SELECT pg_temp.expect_ok(
  $$UPDATE ledger_accounts SET type = 'INCOME', code = '4200' WHERE code = '6200'$$,
  'account: unused account can be retyped');
SELECT pg_temp.expect_fail(
  $$DELETE FROM ledger_accounts WHERE code = '4900'$$,
  'account: account with postings cannot be deleted');

-- ── Audit log is append-only (Phase 0) ──────────────────────────────────────
SELECT pg_temp.expect_ok(
  $$INSERT INTO audit_logs (id, "actorType", action, "entityType", "entityId")
    VALUES ('a1', 'USER', 'journal.post', 'JournalEntry', 'e-draft')$$,
  'audit: rows can be written');
SELECT pg_temp.expect_fail(
  $$UPDATE audit_logs SET action = 'tampered' WHERE id = 'a1'$$,
  'audit: rows cannot be edited');
SELECT pg_temp.expect_fail(
  $$DELETE FROM audit_logs WHERE id = 'a1'$$,
  'audit: rows cannot be deleted');
SELECT pg_temp.expect_fail(
  $$TRUNCATE audit_logs$$,
  'audit: table cannot be truncated');

-- ── Put the chart of accounts back as we found it ──────────────────────────
-- The account checks above rename 1200 and retype 6200 to prove they can.
-- Undo both, so the browser tests (which pick accounts by name) and anyone
-- else using this database see the seeded chart.
UPDATE ledger_accounts SET name = 'Business bank account' WHERE code = '1200';
UPDATE ledger_accounts SET type = 'EXPENSE', code = '6200' WHERE code = '4200';

-- Same reasoning for the lock date: the checks above leave it at 30 June 2026,
-- which silently refuses every back-dated posting the browser tests make.
UPDATE company_settings SET "lockDate" = NULL WHERE id = 'default';

-- ── Leave the numbering counter consistent ──────────────────────────────────
-- The checks above post entries with hand-written numbers, which the counter
-- knows nothing about. Move it past them so posting-service.ts can run against
-- the same database afterwards. (The service clamps for exactly this case, but
-- leaving the books in an inconsistent state after a check would be sloppy.)
UPDATE company_settings
   SET "nextJournalNumber" = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries)
 WHERE id = 'default';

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
    RAISE EXCEPTION '% ledger rule check(s) failed', failed;
  END IF;
END $$;
