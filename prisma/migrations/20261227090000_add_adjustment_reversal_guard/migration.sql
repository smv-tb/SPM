-- An accrual or prepayment is posted with its reversal on the next day, which
-- `postJournal` writes in the same transaction. That rule lives in TypeScript
-- (src/lib/accounting/adjustments.ts); this is the same rule in the database,
-- so a raw insert or another writer cannot leave an ADJUSTMENT posted alone.
--
-- Checked at commit, not on the update: the adjustment and its reversal are
-- written in one transaction and the database sees them one row at a time.
-- `NEW.date + 1` is the next calendar day, as `adjustmentReversalDate`
-- produces — both dates are UTC calendar days held at midnight.
CREATE FUNCTION "journal_entries_adjustment_reversal_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "journal_entries"
     WHERE "status" = 'POSTED'
       AND "sourceType" = 'REVERSAL'
       AND "reversesId" = NEW."id"
       AND "date" = NEW."date" + 1
  ) THEN
    RAISE EXCEPTION 'Journal % is an accrual or prepayment without a posted reversal dated the next day', NEW."id";
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "journal_entries_adjustment_reversal_guard"
  AFTER INSERT OR UPDATE ON "journal_entries"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."status" = 'POSTED' AND NEW."sourceType" = 'ADJUSTMENT')
  EXECUTE FUNCTION "journal_entries_adjustment_reversal_guard"();
