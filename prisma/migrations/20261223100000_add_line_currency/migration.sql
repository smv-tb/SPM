-- Multi-currency, step 1: a journal line can say which currency the money
-- moved in, how much of it, and the rate used. Debit and credit stay sterling,
-- so every report, the trial balance and the VAT return read exactly what they
-- did before. Existing lines are left as they are: null means sterling.

-- AlterTable
ALTER TABLE "journal_lines" ADD COLUMN     "currency" TEXT,
ADD COLUMN     "currencyAmount" DECIMAL(14,2),
ADD COLUMN     "exchangeRate" DECIMAL(18,6);

-- CreateTable
CREATE TABLE "exchange_rates" (
    "id" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "rate" DECIMAL(18,6) NOT NULL,
    "source" TEXT NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exchange_rates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "exchange_rates_currency_date_key" ON "exchange_rates"("currency", "date");

-- AddForeignKey
ALTER TABLE "exchange_rates" ADD CONSTRAINT "exchange_rates_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ─── Shape rules ───────────────────────────────────────────────────────────
-- All three or none; never sterling dressed up as foreign; and the foreign
-- amount on the same side as the sterling one. Zero is allowed: a period-end
-- revaluation moves sterling while the foreign balance stays put. Whether the
-- rate explains the two amounts is the posting service's check, not this one:
-- a rate derived from a bank's own figures is rounded, and the amounts win.
ALTER TABLE "journal_lines"
  ADD CONSTRAINT "journal_lines_currency_check" CHECK (
    ("currency" IS NULL AND "currencyAmount" IS NULL AND "exchangeRate" IS NULL)
    OR (
      "currency" IS NOT NULL AND "currencyAmount" IS NOT NULL AND "exchangeRate" IS NOT NULL
      AND "currency" ~ '^[A-Z]{3}$' AND "currency" <> 'GBP'
      AND "exchangeRate" > 0
      AND (("debit" > 0 AND "currencyAmount" >= 0) OR ("credit" > 0 AND "currencyAmount" <= 0))
    )
  );

ALTER TABLE "exchange_rates"
  ADD CONSTRAINT "exchange_rates_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$' AND "currency" <> 'GBP'),
  ADD CONSTRAINT "exchange_rates_rate_check" CHECK ("rate" > 0),
  ADD CONSTRAINT "exchange_rates_source_check" CHECK (length(btrim("source")) BETWEEN 1 AND 100);
