-- Duplicate scenario names are refused by the database, not only by the read
-- before the write in src/lib/company/equity-model.ts, so a lost race is a 409
-- rather than a second scenario. The rule matches that check: case- and
-- trim-insensitive.
DROP INDEX "equity_scenarios_name_key";
CREATE UNIQUE INDEX "equity_scenarios_name_key" ON "equity_scenarios" (lower(btrim("name")));
