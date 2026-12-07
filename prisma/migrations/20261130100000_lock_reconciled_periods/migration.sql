-- A match inside the closed period cannot be undone (roadmap 6.5): it is part
-- of the reconciliation that period was closed on. "Inside" means a statement
-- line and a book line both dated on or before the lock date. The same rule as
-- unreconcile() in src/lib/accounting/reconciliation.ts; re-opening the books
-- lifts it.
--
-- Checked from both sides, because unmatching clears the statement lines first
-- and then deletes the book lines, and a script could do it the other way round.

CREATE FUNCTION "statement_lines_locked_match"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  closed_to date;
BEGIN
  SELECT "lockDate" INTO closed_to FROM "company_settings" WHERE "id" = 'default';
  IF closed_to IS NOT NULL AND OLD."date" <= closed_to AND EXISTS (
    SELECT 1 FROM "reconciled_journal_lines" r
      JOIN "journal_lines" l ON l."id" = r."journalLineId"
      JOIN "journal_entries" e ON e."id" = l."entryId"
     WHERE r."reconciliationId" = OLD."reconciliationId" AND e."date" <= closed_to
  ) THEN
    RAISE EXCEPTION 'The books are closed to %: a match inside that period cannot be undone', closed_to;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "statement_lines_locked_match"
  BEFORE UPDATE OF "reconciliationId" ON "statement_lines"
  FOR EACH ROW
  WHEN (OLD."reconciliationId" IS NOT NULL AND NEW."reconciliationId" IS DISTINCT FROM OLD."reconciliationId")
  EXECUTE FUNCTION "statement_lines_locked_match"();

CREATE FUNCTION "reconciled_journal_lines_locked_match"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  closed_to date;
BEGIN
  SELECT "lockDate" INTO closed_to FROM "company_settings" WHERE "id" = 'default';
  IF closed_to IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM "journal_lines" l JOIN "journal_entries" e ON e."id" = l."entryId"
        WHERE l."id" = OLD."journalLineId" AND e."date" <= closed_to
     )
     AND EXISTS (
       SELECT 1 FROM "statement_lines" s
        WHERE s."reconciliationId" = OLD."reconciliationId" AND s."date" <= closed_to
     )
  THEN
    RAISE EXCEPTION 'The books are closed to %: a match inside that period cannot be undone', closed_to;
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "reconciled_journal_lines_locked_match"
  BEFORE DELETE ON "reconciled_journal_lines"
  FOR EACH ROW EXECUTE FUNCTION "reconciled_journal_lines_locked_match"();
