-- Multi-currency, step 2: a bank account can be kept in another currency. Its
-- statements are in that currency, so its reconciliation compares the foreign
-- amounts; the ledger behind it stays in sterling. Existing accounts are GBP
-- and every rule below leaves them exactly as they were.

ALTER TABLE "bank_accounts"
  ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'GBP',
  ADD COLUMN "bankName" TEXT;

-- What identifies an account depends on where it is: a sort code and number in
-- the UK, the bank's name and a number elsewhere (always sealed: there are no
-- legacy plain-text rows to allow for), the last four digits for a card. A
-- card is always sterling.
ALTER TABLE "bank_accounts"
  DROP CONSTRAINT "bank_accounts_kind_details_check",
  ADD CONSTRAINT "bank_accounts_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT "bank_accounts_kind_details_check" CHECK (
    ("kind" = 'BANK' AND "currency" = 'GBP'
      AND "sortCode" IS NOT NULL AND "accountNumber" IS NOT NULL
      AND "cardLastFour" IS NULL AND "bankName" IS NULL)
    OR
    ("kind" = 'BANK' AND "currency" <> 'GBP'
      AND "sortCode" IS NULL AND "cardLastFour" IS NULL
      AND "accountNumber" IS NOT NULL AND "accountNumber" ~ '^v1\.'
      AND "bankName" IS NOT NULL AND length(btrim("bankName")) > 0)
    OR
    ("kind" = 'CREDIT_CARD' AND "currency" = 'GBP'
      AND "sortCode" IS NULL AND "accountNumber" IS NULL AND "accountNumberIdx" IS NULL
      AND "bankName" IS NULL
      AND "cardLastFour" IS NOT NULL AND "cardLastFour" ~ '^[0-9]{4}$')
  );

-- As before, plus: the currency is fixed once set, and a ledger account that
-- already holds lines in anything else cannot become a foreign bank account.
CREATE OR REPLACE FUNCTION "bank_accounts_ledger_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  account "ledger_accounts"%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."kind" <> OLD."kind" THEN
    RAISE EXCEPTION 'A bank account cannot become a credit card, or a card a bank account';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."currency" <> OLD."currency" THEN
    RAISE EXCEPTION 'The currency of a bank account cannot change';
  END IF;
  IF NEW."currency" <> 'GBP' THEN
    -- Waits for any posting to this account still in flight, so the check
    -- below sees it (journal_lines_bank_currency_guard takes the other side).
    PERFORM 1 FROM "ledger_accounts" WHERE "id" = NEW."ledgerAccountId" FOR UPDATE;
    IF EXISTS (
      SELECT 1 FROM "journal_lines"
       WHERE "accountId" = NEW."ledgerAccountId" AND "currency" IS DISTINCT FROM NEW."currency"
    ) THEN
      RAISE EXCEPTION 'That ledger account already holds entries that are not in %', NEW."currency";
    END IF;
  END IF;
  SELECT * INTO account FROM "ledger_accounts" WHERE "id" = NEW."ledgerAccountId";
  IF NEW."kind" = 'BANK' THEN
    IF account."type" <> 'ASSET' OR account."code" NOT BETWEEN '1200' AND '1299' THEN
      RAISE EXCEPTION 'Account % is not a bank account (12xx)', account."code";
    END IF;
  ELSE
    IF account."type" <> 'LIABILITY' OR account."code" NOT BETWEEN '2000' AND '2099' THEN
      RAISE EXCEPTION 'Account % is not a credit card account (20xx)', account."code";
    END IF;
  END IF;
  IF account."isArchived" THEN
    RAISE EXCEPTION 'Account % is archived', account."code";
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER "bank_accounts_ledger_guard" ON "bank_accounts";
CREATE TRIGGER "bank_accounts_ledger_guard"
  BEFORE INSERT OR UPDATE OF "ledgerAccountId", "kind", "currency" ON "bank_accounts"
  FOR EACH ROW EXECUTE FUNCTION "bank_accounts_ledger_guard"();

-- Every line on a foreign bank's ledger account says how much moved in that
-- currency; one that did not would put the account out for good.
CREATE FUNCTION "journal_lines_bank_currency_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  bank_currency text;
BEGIN
  -- The lock the foreign key takes anyway, taken before looking.
  PERFORM 1 FROM "ledger_accounts" WHERE "id" = NEW."accountId" FOR KEY SHARE;
  SELECT "currency" INTO bank_currency FROM "bank_accounts" WHERE "ledgerAccountId" = NEW."accountId";
  IF bank_currency <> 'GBP' AND NEW."currency" IS DISTINCT FROM bank_currency THEN
    RAISE EXCEPTION 'A line on this bank account needs its amount in %', bank_currency;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "journal_lines_bank_currency_guard"
  BEFORE INSERT OR UPDATE OF "accountId", "currency" ON "journal_lines"
  FOR EACH ROW EXECUTE FUNCTION "journal_lines_bank_currency_guard"();

-- The two sides of a reconciliation are the same money, in the account's own
-- currency. The guard above means every book line on a foreign account has one.
CREATE OR REPLACE FUNCTION "check_reconciliation_balance"(rec_id text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  bank_side numeric;
  book_side numeric;
  bank_lines integer;
  book_lines integer;
  account_currency text;
BEGIN
  SELECT b."currency" INTO account_currency
    FROM "bank_reconciliations" r JOIN "bank_accounts" b ON b."id" = r."bankAccountId"
   WHERE r."id" = rec_id;
  IF account_currency IS NULL THEN
    RETURN;
  END IF;
  SELECT count(*), COALESCE(sum("amount"), 0) INTO bank_lines, bank_side
    FROM "statement_lines" WHERE "reconciliationId" = rec_id;
  SELECT count(*),
         COALESCE(sum(CASE WHEN account_currency = 'GBP' THEN l."debit" - l."credit" ELSE l."currencyAmount" END), 0)
    INTO book_lines, book_side
    FROM "reconciled_journal_lines" r JOIN "journal_lines" l ON l."id" = r."journalLineId"
   WHERE r."reconciliationId" = rec_id;
  IF bank_lines = 0 OR book_lines = 0 THEN
    RAISE EXCEPTION 'A reconciliation needs statement lines and book entries';
  END IF;
  IF bank_side <> book_side THEN
    RAISE EXCEPTION 'The statement (%) and the books (%) do not agree', bank_side, book_side;
  END IF;
END;
$$;
