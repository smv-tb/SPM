/**
 * Pure rules for the non-statutory equity model: no Prisma, no audit, so a
 * client component can import them without pulling the database in.
 *
 * Percentages are derived, never stored. Integer basis points are used so a
 * value such as 69.43 cannot come out as 69.42999999999999.
 */

export const EQUITY_STATUSES = ["ISSUED", "PROMISED", "OFFERED", "RESERVED", "PLACEHOLDER", "PLANNED"] as const;
export type EquityStatus = (typeof EQUITY_STATUSES)[number];

/** Percent of the model base as basis points, rounded half up. */
export function rowPercent(shares: number, baseShares: number): string {
  if (baseShares <= 0) throw new RangeError("Model base shares must be above zero");
  const basisPoints = Math.floor((2 * shares * 10_000 + baseShares) / (2 * baseShares));
  return `${Math.trunc(basisPoints / 100)}.${String(basisPoints % 100).padStart(2, "0")}`;
}

export function scenarioSummary(scenario: { baseShares: number }, rows: { shares: number }[]) {
  const allocatedShares = rows.reduce((sum, row) => sum + row.shares, 0);
  return {
    allocatedShares,
    allocatedPercent: rowPercent(allocatedShares, scenario.baseShares),
    unallocatedShares: scenario.baseShares - allocatedShares,
    balanced: allocatedShares === scenario.baseShares,
  };
}
