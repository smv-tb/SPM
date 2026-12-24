-- Multi-currency, step 3: balances held in another currency are restated at
-- the closing rate for a period end. The difference is an unrealised gain or
-- loss, posted on the day and reversed on the next, so the ledger goes back to
-- the pounds each entry was really recorded at.

ALTER TYPE "JournalSourceType" ADD VALUE 'REVALUATION';

-- The rate each balance was restated at, kept even when it changed nothing:
-- that a balance needed no adjustment is worth being able to show.
CREATE TABLE "currency_revaluations" (
    "id" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "currency" TEXT NOT NULL,
    "rate" DECIMAL(18,6) NOT NULL,
    "source" TEXT NOT NULL,
    "entryId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "currency_revaluations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "currency_revaluations_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$' AND "currency" <> 'GBP'),
    CONSTRAINT "currency_revaluations_rate_check" CHECK ("rate" > 0),
    CONSTRAINT "currency_revaluations_source_check" CHECK (length(btrim("source")) BETWEEN 1 AND 100)
);
CREATE INDEX "currency_revaluations_date_currency_idx" ON "currency_revaluations"("date", "currency");
CREATE INDEX "currency_revaluations_entryId_idx" ON "currency_revaluations"("entryId");
ALTER TABLE "currency_revaluations" ADD CONSTRAINT "currency_revaluations_entryId_fkey"
  FOREIGN KEY ("entryId") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "currency_revaluations" ADD CONSTRAINT "currency_revaluations_createdById_fkey"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Where the differences go. A gain is a credit on the same account.
INSERT INTO "ledger_accounts" ("id", "code", "name", "type", "isSystem", "updatedAt")
VALUES (gen_random_uuid()::text, '8100', 'Exchange gains and losses', 'EXPENSE', true, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

-- An account someone already keeps at 8100 stays theirs: ours then takes the
-- next free code. It is found as the system account between 8100 and 8199.
DO $$
DECLARE
  free_code text;
BEGIN
  IF EXISTS (SELECT 1 FROM "ledger_accounts" WHERE "isSystem" AND "code" BETWEEN '8100' AND '8199') THEN
    RETURN;
  END IF;
  SELECT n::text INTO free_code
    FROM generate_series(8101, 8199) AS n
   WHERE NOT EXISTS (SELECT 1 FROM "ledger_accounts" WHERE "code" = n::text)
   ORDER BY n LIMIT 1;
  IF free_code IS NULL THEN
    RAISE EXCEPTION 'No free account code from 8100 to 8199 for "Exchange gains and losses"';
  END IF;
  INSERT INTO "ledger_accounts" ("id", "code", "name", "type", "isSystem", "updatedAt")
  VALUES (gen_random_uuid()::text, free_code, 'Exchange gains and losses', 'EXPENSE', true, CURRENT_TIMESTAMP);
END;
$$;
