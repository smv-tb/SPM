-- A loan with a connected company can be agreed in another currency. What is
-- owed is then a sum in that currency, worth a different number of pounds each
-- year end, so every entry on it has to say how much of that currency it was.
-- Existing companies are GBP, and nothing about them changes.

ALTER TABLE "connected_companies"
  ADD COLUMN "loanCurrency" TEXT NOT NULL DEFAULT 'GBP',
  ADD CONSTRAINT "connected_companies_loan_currency_check" CHECK ("loanCurrency" ~ '^[A-Z]{3}$');

-- The currency can change only while no loan entry would be left in the wrong
-- one. An entry and its reversal cancel out, so a mistake can be reversed and
-- the currency then put right (a reversal cannot itself be reversed).
CREATE FUNCTION "connected_companies_loan_currency_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."loanCurrency" = OLD."loanCurrency" THEN
    RETURN NEW;
  END IF;
  -- Waits for any posting with this company still in flight, so the check
  -- below sees it (journal_lines_loan_currency_guard takes the other side).
  PERFORM 1 FROM "connected_companies" WHERE "id" = OLD."id" FOR UPDATE;
  IF EXISTS (
    SELECT 1
      FROM "journal_lines" l
      JOIN "ledger_accounts" a ON a."id" = l."accountId"
      JOIN "journal_entries" e ON e."id" = l."entryId"
     WHERE l."connectedCompanyId" = OLD."id"
       AND a."connectedRole" IN ('OWED_BY', 'OWED_TO')
       AND (NEW."loanCurrency" = 'GBP' OR l."currency" IS DISTINCT FROM NEW."loanCurrency")
       AND NOT (e."status" = 'POSTED' AND (
             e."reversesId" IS NOT NULL
             OR EXISTS (SELECT 1 FROM "journal_entries" r WHERE r."reversesId" = e."id" AND r."status" = 'POSTED')))
  ) THEN
    RAISE EXCEPTION 'Loans with % are already recorded in another currency', OLD."name";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "connected_companies_loan_currency_guard"
  BEFORE UPDATE OF "loanCurrency" ON "connected_companies"
  FOR EACH ROW EXECUTE FUNCTION "connected_companies_loan_currency_guard"();

CREATE FUNCTION "journal_lines_loan_currency_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  loan_currency text;
BEGIN
  IF NEW."connectedCompanyId" IS NULL THEN
    RETURN NEW;
  END IF;
  -- The lock the foreign key takes anyway, taken before looking.
  SELECT "loanCurrency" INTO loan_currency
    FROM "connected_companies" WHERE "id" = NEW."connectedCompanyId" FOR KEY SHARE;
  IF loan_currency <> 'GBP' AND NEW."currency" IS DISTINCT FROM loan_currency AND EXISTS (
    SELECT 1 FROM "ledger_accounts"
     WHERE "id" = NEW."accountId" AND "connectedRole" IN ('OWED_BY', 'OWED_TO')
  ) THEN
    RAISE EXCEPTION 'A loan entry with this company needs its amount in %', loan_currency;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "journal_lines_loan_currency_guard"
  BEFORE INSERT OR UPDATE OF "accountId", "currency", "connectedCompanyId" ON "journal_lines"
  FOR EACH ROW EXECUTE FUNCTION "journal_lines_loan_currency_guard"();
