-- Companies this one owns, is owned by, or shares an owner with. Each is a
-- separate legal person, so money that passes between them is a loan, an
-- investment or a purchase, never a transfer between our own accounts. A
-- journal line can say which company it was with, and on the three accounts
-- below it must: what each company owes is then a sum of the ledger, and the
-- companies always add up to the account.

CREATE TYPE "ConnectedRelationship" AS ENUM ('SUBSIDIARY', 'PARENT', 'COMMON_OWNER');
CREATE TYPE "ConnectedAccountRole" AS ENUM ('INVESTMENT', 'OWED_BY', 'OWED_TO');

CREATE TABLE "connected_companies" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "registrationNumber" TEXT,
    "relationship" "ConnectedRelationship" NOT NULL,
    "percentHeld" DECIMAL(5,2),
    "connectedFrom" DATE,
    "connectedTo" DATE,
    "contactId" TEXT,
    "notes" TEXT,
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connected_companies_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "connected_companies_name_check" CHECK (length(btrim("name")) > 0),
    CONSTRAINT "connected_companies_percent_check" CHECK (
      ("percentHeld" IS NULL OR ("percentHeld" > 0 AND "percentHeld" <= 100))
      AND ("relationship" <> 'SUBSIDIARY' OR "percentHeld" IS NOT NULL)
    ),
    CONSTRAINT "connected_companies_dates_check" CHECK (
      "connectedFrom" IS NULL OR "connectedTo" IS NULL OR "connectedTo" >= "connectedFrom"
    )
);
CREATE UNIQUE INDEX "connected_companies_name_unique" ON "connected_companies" (lower(btrim("name")));
CREATE UNIQUE INDEX "connected_companies_contactId_key" ON "connected_companies"("contactId");
ALTER TABLE "connected_companies" ADD CONSTRAINT "connected_companies_contactId_fkey"
  FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "journal_lines" ADD COLUMN "connectedCompanyId" TEXT;
CREATE INDEX "journal_lines_connectedCompanyId_idx" ON "journal_lines"("connectedCompanyId");
-- Restrict: a company with entries is archived, never deleted.
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_connectedCompanyId_fkey"
  FOREIGN KEY ("connectedCompanyId") REFERENCES "connected_companies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ledger_accounts" ADD COLUMN "connectedRole" "ConnectedAccountRole";
CREATE UNIQUE INDEX "ledger_accounts_connectedRole_key" ON "ledger_accounts"("connectedRole");

-- The accounts, each at the first free code from its usual one: an account
-- already there keeps its code and its meaning. Found by role, never by code.
DO $$
DECLARE
  wanted record;
  free_code text;
BEGIN
  FOR wanted IN
    SELECT * FROM (VALUES
      ('INVESTMENT', 1050, 1099, 'Investments in subsidiaries', 'ASSET'),
      ('OWED_BY',    1310, 1399, 'Owed by connected companies', 'ASSET'),
      ('OWED_TO',    2120, 2149, 'Owed to connected companies', 'LIABILITY')
    ) AS v(role, first_code, last_code, name, type)
  LOOP
    SELECT n::text INTO free_code
      FROM generate_series(wanted.first_code, wanted.last_code) AS n
     WHERE NOT EXISTS (SELECT 1 FROM "ledger_accounts" WHERE "code" = n::text)
     ORDER BY n LIMIT 1;
    IF free_code IS NULL THEN
      RAISE EXCEPTION 'No free account code from % to % for "%"', wanted.first_code, wanted.last_code, wanted.name;
    END IF;
    INSERT INTO "ledger_accounts" ("id", "code", "name", "type", "isSystem", "connectedRole", "updatedAt")
    VALUES (gen_random_uuid()::text, free_code, wanted.name, wanted.type::"LedgerAccountType", true,
            wanted.role::"ConnectedAccountRole", CURRENT_TIMESTAMP);
  END LOOP;
END;
$$;

CREATE FUNCTION "ledger_accounts_connected_role_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."connectedRole" IS DISTINCT FROM OLD."connectedRole" THEN
    RAISE EXCEPTION 'What account % is for cannot change', OLD."code";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ledger_accounts_connected_role_guard"
  BEFORE UPDATE ON "ledger_accounts"
  FOR EACH ROW EXECUTE FUNCTION "ledger_accounts_connected_role_guard"();

CREATE FUNCTION "journal_lines_connected_company_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."connectedCompanyId" IS NULL AND EXISTS (
    SELECT 1 FROM "ledger_accounts" WHERE "id" = NEW."accountId" AND "connectedRole" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'A line on this account needs the connected company it is with';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "journal_lines_connected_company_guard"
  BEFORE INSERT OR UPDATE OF "accountId", "connectedCompanyId" ON "journal_lines"
  FOR EACH ROW EXECUTE FUNCTION "journal_lines_connected_company_guard"();

-- Loans and shares are not bought on a supplier's bill (`isBillAccount`).
CREATE OR REPLACE FUNCTION "bill_lines_account_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  account "ledger_accounts"%ROWTYPE;
BEGIN
  IF NEW."accountId" IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO account FROM "ledger_accounts" WHERE "id" = NEW."accountId";
  IF account."connectedRole" IS NOT NULL OR NOT (account."type" = 'EXPENSE'
          OR (account."type" = 'ASSET' AND account."code" <> '1100' AND account."code" NOT LIKE '12%')) THEN
    RAISE EXCEPTION 'Account % cannot take a bill line: choose an expense account, or an asset that is not trade debtors, a bank or a connected company',
      account."code";
  END IF;
  IF account."isArchived" THEN
    RAISE EXCEPTION 'Account % is archived and cannot take new bills', account."code";
  END IF;

  RETURN NEW;
END;
$$;
