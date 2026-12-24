-- Audit-log hash chain (S3.3). Throwaway database only.
--   psql -d books_test -q -v ON_ERROR_STOP=1 -f prisma/checks/audit-chain.sql
-- Tampering is done inside transactions that are rolled back, so the database is left as found.
\set ON_ERROR_STOP on
\o /dev/null

CREATE TEMP TABLE results (name text, ok boolean);
CREATE FUNCTION pg_temp.chk(n text, ok boolean) RETURNS void LANGUAGE sql AS $$ INSERT INTO results VALUES (n, ok) $$;

-- 1. New rows are chained, and a client cannot choose their position or hash.
INSERT INTO audit_logs (id, "actorType", action, "entityType", "entityId", "chainSeq", "prevHash", "hash")
VALUES ('chain-a', 'SYSTEM', 'check.a', 't', '1', 999, 'forged', 'forged'),
       ('chain-b', 'SYSTEM', 'check.b', 't', '2', 1, '', '');
SELECT pg_temp.chk('supplied chain fields are overwritten',
  (SELECT count(*) = 0 FROM audit_logs WHERE hash IN ('forged', '') OR "prevHash" = 'forged'));
SELECT pg_temp.chk('rows link to their predecessor',
  (SELECT bool_and(a."prevHash" = p.hash) FROM audit_logs a JOIN audit_logs p ON p."chainSeq" = a."chainSeq" - 1));
SELECT pg_temp.chk('chain is intact', (SELECT "brokenAt" IS NULL AND "rows" = "headSeq" FROM audit_chain_check()));

-- 2. Tampering is found, at the right row. Each case lifts the guard in a transaction that is rolled back.
BEGIN;
ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update_delete;
UPDATE audit_logs SET "actorLabel" = 'someone else' WHERE id = 'chain-a';
SELECT (SELECT "brokenAt" = (SELECT "chainSeq" FROM audit_logs WHERE id = 'chain-a') FROM audit_chain_check()) AS t_edit \gset
ROLLBACK;

BEGIN;
ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update_delete;
DELETE FROM audit_logs WHERE id = 'chain-a';
SELECT (SELECT "brokenAt" IS NOT NULL FROM audit_chain_check()) AS t_delete \gset
ROLLBACK;

BEGIN;
ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update_delete;
-- Recomputing one row's own hash still leaves the next row's link broken.
UPDATE audit_logs SET "actorLabel" = 'edited' WHERE id = 'chain-a';
UPDATE audit_logs a SET hash = audit_logs_row_hash(a, a."chainSeq", a."prevHash") WHERE id = 'chain-a';
SELECT (SELECT "brokenAt" = (SELECT "chainSeq" + 1 FROM audit_logs WHERE id = 'chain-a') FROM audit_chain_check()) AS t_fixup \gset
ROLLBACK;

BEGIN;
ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_no_update_delete;
ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_chain_insert;
INSERT INTO audit_logs (id, "actorType", action, "entityType", "entityId", "chainSeq", "prevHash", "hash")
VALUES ('chain-x', 'SYSTEM', 'forged', 't', '3', (SELECT max("chainSeq") + 1 FROM audit_logs), 'x', 'y');
SELECT (SELECT "brokenAt" IS NOT NULL FROM audit_chain_check()) AS t_forged \gset
ROLLBACK;

SELECT pg_temp.chk('edited row detected', :'t_edit'::boolean);
SELECT pg_temp.chk('deleted row detected', :'t_delete'::boolean);
SELECT pg_temp.chk('edit with its own hash fixed up still detected', :'t_fixup'::boolean);
SELECT pg_temp.chk('forged appended row detected', :'t_forged'::boolean);

-- 3. The guards are back and the chain is still intact.
SELECT pg_temp.chk('rollbacks left the chain intact', (SELECT "brokenAt" IS NULL FROM audit_chain_check()));
SELECT pg_temp.chk('append-only trigger still enabled',
  (SELECT tgenabled = 'O' FROM pg_trigger WHERE tgname = 'audit_logs_no_update_delete'));

\o
SELECT name, CASE WHEN ok THEN 'ok' ELSE 'FAIL' END FROM results;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM results WHERE NOT ok) THEN RAISE EXCEPTION 'audit chain checks failed'; END IF; END $$;
