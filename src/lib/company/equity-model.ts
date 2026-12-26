import type { Prisma } from "@prisma/client";
import { AccountingError } from "@/lib/accounting/errors";
import { recordAudit, type AuditActor } from "@/lib/audit";

/**
 * The only code that writes `EquityScenario` and `EquityModelRow`. It never reads
 * or writes the statutory share register or the ledger: these rows are a plan,
 * and turning one into shares stays a board-resolution action in the Register tab.
 *
 * Percentages are derived, never stored. Integer basis points are used so a
 * value such as 69.43 cannot come out as 69.42999999999999.
 */

type Tx = Prisma.TransactionClient;

export const EQUITY_STATUSES = ["ISSUED", "PROMISED", "OFFERED", "RESERVED", "PLACEHOLDER", "PLANNED"] as const;
export type EquityStatus = (typeof EQUITY_STATUSES)[number];

/** Percent of the model base, rounded to 2 places, as a string with 2 decimals. */
export function rowPercent(shares: number, baseShares: number): string {
  if (baseShares <= 0) throw new RangeError("Model base shares must be above zero");
  const basisPoints = Math.round((shares * 10_000) / baseShares);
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

function text(value: string, what: string, max: number): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    throw new AccountingError("INVALID_TEXT", `${what} must be 1 to ${max} characters`, 422);
  }
  return trimmed;
}

function positive(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new AccountingError("BAD_AMOUNT", `${what} must be a whole number above zero`, 422);
  }
  return value;
}

const noteOf = (note: string | null | undefined) => (note?.trim() ? note.trim() : null);

// ── Serializers ───────────────────────────────────────────────────────────

export const serializeEquityRow = (row: {
  id: string;
  scenarioId: string;
  holder: string;
  instrument: string;
  status: EquityStatus;
  shares: number;
  note: string | null;
}) => ({
  id: row.id,
  scenarioId: row.scenarioId,
  holder: row.holder,
  instrument: row.instrument,
  status: row.status,
  shares: row.shares,
  note: row.note,
});

export const serializeEquityScenario = (scenario: {
  id: string;
  name: string;
  baseShares: number;
  note: string | null;
  rows: Parameters<typeof serializeEquityRow>[0][];
}) => ({
  id: scenario.id,
  name: scenario.name,
  baseShares: scenario.baseShares,
  note: scenario.note,
  rows: scenario.rows.map(serializeEquityRow),
});

// ── Scenarios ─────────────────────────────────────────────────────────────

const auditableScenario = (s: { name: string; baseShares: number; note: string | null }) => ({
  name: s.name,
  baseShares: s.baseShares,
  note: s.note,
});

export type EquityScenarioInput = { name: string; baseShares: number; note?: string | null };

export function listEquityScenarios(db: Pick<Tx, "equityScenario">) {
  return db.equityScenario.findMany({
    orderBy: { createdAt: "asc" },
    include: { rows: { orderBy: { createdAt: "asc" } } },
  });
}

export async function createScenario(tx: Tx, input: EquityScenarioInput, actor: AuditActor) {
  const name = text(input.name, "Scenario name", 80);
  const baseShares = positive(input.baseShares, "Model base shares");

  const clash = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "equity_scenarios" WHERE lower(btrim("name")) = lower(${name}) LIMIT 1`;
  if (clash.length > 0) throw new AccountingError("DUPLICATE_SCENARIO", `There is already a scenario called ${name}`, 409);

  const created = await tx.equityScenario.create({ data: { name, baseShares, note: noteOf(input.note) } });
  await recordAudit(tx, {
    actor,
    action: "equity_scenario.create",
    entityType: "EquityScenario",
    entityId: created.id,
    after: auditableScenario(created),
  });
  return created;
}

export type EquityScenarioPatch = { name?: string; baseShares?: number; note?: string | null };

export async function updateScenario(tx: Tx, id: string, patch: EquityScenarioPatch, actor: AuditActor) {
  const before = await tx.equityScenario.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Equity scenario not found", 404);

  const data: { name?: string; baseShares?: number; note?: string | null } = {};
  if (patch.name !== undefined) {
    const name = text(patch.name, "Scenario name", 80);
    const clash = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "equity_scenarios"
       WHERE lower(btrim("name")) = lower(${name}) AND "id" <> ${id} LIMIT 1`;
    if (clash.length > 0) throw new AccountingError("DUPLICATE_SCENARIO", `There is already a scenario called ${name}`, 409);
    data.name = name;
  }
  if (patch.baseShares !== undefined) data.baseShares = positive(patch.baseShares, "Model base shares");
  if (patch.note !== undefined) data.note = noteOf(patch.note);

  const after = await tx.equityScenario.update({ where: { id }, data });
  await recordAudit(tx, {
    actor,
    action: "equity_scenario.update",
    entityType: "EquityScenario",
    entityId: id,
    before: auditableScenario(before),
    after: auditableScenario(after),
  });
  return after;
}

export async function deleteScenario(tx: Tx, id: string, actor: AuditActor) {
  const before = await tx.equityScenario.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Scenario not found", 404);

  const rows = await tx.equityModelRow.count({ where: { scenarioId: id } });
  if (rows > 0) {
    throw new AccountingError(
      "SCENARIO_NOT_EMPTY",
      `This scenario has ${rows} ${rows === 1 ? "row" : "rows"}. Remove its rows first.`,
      409,
    );
  }

  await tx.equityScenario.delete({ where: { id } });
  await recordAudit(tx, {
    actor,
    action: "equity_scenario.delete",
    entityType: "EquityScenario",
    entityId: id,
    before: auditableScenario(before),
  });
}

// ── Rows ──────────────────────────────────────────────────────────────────

const auditableRow = (row: {
  scenarioId: string;
  holder: string;
  instrument: string;
  status: string;
  shares: number;
  note: string | null;
}) => ({
  scenarioId: row.scenarioId,
  holder: row.holder,
  instrument: row.instrument,
  status: row.status,
  shares: row.shares,
  note: row.note,
});

export type EquityRowInput = {
  scenarioId: string;
  holder: string;
  instrument: string;
  status: EquityStatus;
  shares: number;
  note?: string | null;
};

export async function createRow(tx: Tx, input: EquityRowInput, actor: AuditActor) {
  const scenario = await tx.equityScenario.findUnique({ where: { id: input.scenarioId }, select: { id: true } });
  if (!scenario) throw new AccountingError("NOT_FOUND", "Equity scenario not found", 404);

  const created = await tx.equityModelRow.create({
    data: {
      scenarioId: input.scenarioId,
      holder: text(input.holder, "Holder", 120),
      instrument: text(input.instrument, "Instrument", 60),
      status: input.status,
      shares: positive(input.shares, "Shares"),
      note: noteOf(input.note),
    },
  });
  await recordAudit(tx, {
    actor,
    action: "equity_row.create",
    entityType: "EquityModelRow",
    entityId: created.id,
    after: auditableRow(created),
  });
  return created;
}

export type EquityRowPatch = {
  holder?: string;
  instrument?: string;
  status?: EquityStatus;
  shares?: number;
  note?: string | null;
};

export async function updateRow(tx: Tx, id: string, patch: EquityRowPatch, actor: AuditActor) {
  const before = await tx.equityModelRow.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Equity model row not found", 404);

  const data: EquityRowPatch = {};
  if (patch.holder !== undefined) data.holder = text(patch.holder, "Holder", 120);
  if (patch.instrument !== undefined) data.instrument = text(patch.instrument, "Instrument", 60);
  if (patch.status !== undefined) data.status = patch.status;
  if (patch.shares !== undefined) data.shares = positive(patch.shares, "Shares");
  if (patch.note !== undefined) data.note = noteOf(patch.note);

  const after = await tx.equityModelRow.update({ where: { id }, data });
  await recordAudit(tx, {
    actor,
    action: "equity_row.update",
    entityType: "EquityModelRow",
    entityId: id,
    before: auditableRow(before),
    after: auditableRow(after),
  });
  return after;
}

export async function deleteRow(tx: Tx, id: string, actor: AuditActor) {
  const before = await tx.equityModelRow.findUnique({ where: { id } });
  if (!before) throw new AccountingError("NOT_FOUND", "Equity model row not found", 404);

  await tx.equityModelRow.delete({ where: { id } });
  await recordAudit(tx, {
    actor,
    action: "equity_row.delete",
    entityType: "EquityModelRow",
    entityId: id,
    before: auditableRow(before),
  });
}
