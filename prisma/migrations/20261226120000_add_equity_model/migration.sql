-- Non-statutory equity model: scenario cap-table rows that sit beside the
-- statutory share register and never touch it or the ledger. Nothing here is a
-- share in issue; a row is a plan line until a board resolution allots shares
-- through the register. The same rules are in src/lib/company/equity-model.ts.

CREATE TYPE "EquityModelStatus" AS ENUM ('ISSUED', 'PROMISED', 'OFFERED', 'RESERVED', 'PLACEHOLDER', 'PLANNED');

CREATE TABLE "equity_scenarios" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "baseShares" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "equity_scenarios_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "equity_model_rows" (
    "id" TEXT NOT NULL,
    "scenarioId" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "instrument" TEXT NOT NULL,
    "status" "EquityModelStatus" NOT NULL,
    "shares" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "equity_model_rows_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "equity_scenarios_name_key" ON "equity_scenarios"("name");
CREATE INDEX "equity_model_rows_scenarioId_idx" ON "equity_model_rows"("scenarioId");

-- Restrict: a scenario with rows is emptied first, so no plan line disappears silently.
ALTER TABLE "equity_model_rows" ADD CONSTRAINT "equity_model_rows_scenarioId_fkey"
  FOREIGN KEY ("scenarioId") REFERENCES "equity_scenarios"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Shape rules ───────────────────────────────────────────────────────────

ALTER TABLE "equity_scenarios"
  ADD CONSTRAINT "equity_scenarios_name_check" CHECK (length(btrim("name")) BETWEEN 1 AND 80),
  ADD CONSTRAINT "equity_scenarios_base_shares_check" CHECK ("baseShares" > 0),
  ADD CONSTRAINT "equity_scenarios_note_check" CHECK ("note" IS NULL OR length(btrim("note")) BETWEEN 1 AND 500);

ALTER TABLE "equity_model_rows"
  ADD CONSTRAINT "equity_model_rows_holder_check" CHECK (length(btrim("holder")) BETWEEN 1 AND 120),
  ADD CONSTRAINT "equity_model_rows_instrument_check" CHECK (length(btrim("instrument")) BETWEEN 1 AND 60),
  ADD CONSTRAINT "equity_model_rows_shares_check" CHECK ("shares" > 0),
  ADD CONSTRAINT "equity_model_rows_note_check" CHECK ("note" IS NULL OR length(btrim("note")) BETWEEN 1 AND 500);
