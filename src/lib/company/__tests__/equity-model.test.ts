import { describe, it, expect, vi, beforeEach } from "vitest";
import { $Enums, type Prisma } from "@prisma/client";
import {
  EQUITY_STATUSES, createRow, createScenario, deleteScenario, rowPercent, scenarioSummary, updateScenario,
} from "../equity-model";
import { recordAudit, type AuditActor } from "@/lib/audit";

vi.mock("@/lib/audit", () => ({ recordAudit: vi.fn() }));

const ACTOR: AuditActor = { type: "SYSTEM", label: "test" };
const SCENARIO = { id: "s1", name: "Plan", baseShares: 100, note: null };

beforeEach(() => {
  vi.mocked(recordAudit).mockClear();
});

describe("rowPercent", () => {
  it("is exact at 2 decimal places", () => {
    expect(rowPercent(810_000, 1_000_000)).toBe("81.00");
    expect(rowPercent(810_000, 1_166_667)).toBe("69.43");
    expect(rowPercent(100_000, 700_000)).toBe("14.29");
    expect(rowPercent(1, 200)).toBe("0.50");
  });

  it("rounds to 2 places without floating-point drift", () => {
    expect(rowPercent(1, 3)).toBe("33.33");
    expect(rowPercent(2, 3)).toBe("66.67");
    expect(rowPercent(1, 10_000)).toBe("0.01");
    expect(rowPercent(1, 100_000)).toBe("0.00");
  });

  it("refuses a base that percentages cannot divide by", () => {
    expect(() => rowPercent(1, 0)).toThrow(RangeError);
    expect(() => rowPercent(1, -100)).toThrow(RangeError);
  });
});

describe("scenarioSummary", () => {
  it("shows a balanced scenario", () => {
    const summary = scenarioSummary({ baseShares: 1_000_000 }, [
      { shares: 810_000 }, { shares: 50_000 }, { shares: 100_000 }, { shares: 20_000 }, { shares: 20_000 },
    ]);
    expect(summary).toEqual({
      allocatedShares: 1_000_000,
      allocatedPercent: "100.00",
      unallocatedShares: 0,
      balanced: true,
    });
  });

  it("reports what is unallocated", () => {
    const summary = scenarioSummary({ baseShares: 1_166_667 }, [
      { shares: 810_000 }, { shares: 50_000 }, { shares: 100_000 }, { shares: 20_000 }, { shares: 20_000 },
    ]);
    expect(summary.allocatedShares).toBe(1_000_000);
    expect(summary.allocatedPercent).toBe("85.71");
    expect(summary.unallocatedShares).toBe(166_667);
    expect(summary.balanced).toBe(false);
  });

  it("reports over-allocation as a negative remainder", () => {
    const summary = scenarioSummary({ baseShares: 100 }, [{ shares: 60 }, { shares: 90 }]);
    expect(summary).toEqual({
      allocatedShares: 150,
      allocatedPercent: "150.00",
      unallocatedShares: -50,
      balanced: false,
    });
  });
});

describe("the status list", () => {
  it("matches the database enum", () => {
    expect([...EQUITY_STATUSES].sort()).toEqual(Object.values($Enums.EquityModelStatus).sort());
  });
});

describe("createScenario", () => {
  it("turns a lost duplicate-name race into a 409", async () => {
    const tx = {
      $queryRaw: async () => [],
      equityScenario: { create: vi.fn().mockRejectedValue({ code: "P2002" }) },
    } as unknown as Prisma.TransactionClient;

    await expect(createScenario(tx, { name: "plan", baseShares: 100 }, ACTOR)).rejects.toMatchObject({
      code: "DUPLICATE_SCENARIO",
      status: 409,
      message: "There is already a scenario called plan",
    });
  });
});

describe("updateScenario", () => {
  it("turns a lost duplicate-name race into a 409", async () => {
    const tx = {
      $queryRaw: async () => [],
      equityScenario: {
        findUnique: async () => SCENARIO,
        update: vi.fn().mockRejectedValue({ code: "P2002" }),
      },
    } as unknown as Prisma.TransactionClient;

    await expect(updateScenario(tx, "s1", { name: "plan" }, ACTOR)).rejects.toMatchObject({
      code: "DUPLICATE_SCENARIO",
      status: 409,
      message: "There is already a scenario called plan",
    });
  });

  it("returns the scenario with its rows", async () => {
    const rows = [
      { id: "r1", scenarioId: "s1", holder: "Alice Example", instrument: "Ordinary", status: "ISSUED", shares: 10, note: null },
    ];
    const update = vi.fn().mockResolvedValue({ ...SCENARIO, baseShares: 200, rows });
    const tx = {
      $queryRaw: async () => [],
      equityScenario: { findUnique: async () => SCENARIO, update },
    } as unknown as Prisma.TransactionClient;

    const updated = await updateScenario(tx, "s1", { baseShares: 200 }, ACTOR);

    expect(updated.rows).toEqual(rows);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ include: { rows: { orderBy: { createdAt: "asc" } } } }));
  });
});

describe("createRow", () => {
  const txWithScenario = (create = vi.fn()) => ({
    equityScenario: { findUnique: async () => ({ id: "s1" }) },
    equityModelRow: { create },
  }) as unknown as Prisma.TransactionClient;

  it("refuses a scenario that does not exist", async () => {
    const tx = { equityScenario: { findUnique: async () => null } } as unknown as Prisma.TransactionClient;

    await expect(createRow(tx, {
      scenarioId: "missing", holder: "Alice Example", instrument: "Ordinary", status: "ISSUED", shares: 1,
    }, ACTOR)).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });

  it("refuses a whitespace-only holder or instrument", async () => {
    const tx = txWithScenario();
    const row = { scenarioId: "s1", holder: "Alice Example", instrument: "Ordinary", status: "ISSUED" as const, shares: 1 };

    await expect(createRow(tx, { ...row, holder: "   " }, ACTOR)).rejects.toMatchObject({
      code: "INVALID_TEXT", status: 422, message: "Holder must be 1 to 120 characters",
    });
    await expect(createRow(tx, { ...row, instrument: "   " }, ACTOR)).rejects.toMatchObject({
      code: "INVALID_TEXT", status: 422, message: "Instrument must be 1 to 60 characters",
    });
  });
});

describe("deleteScenario", () => {
  it("refuses while the scenario has rows, before deleting anything", async () => {
    const tx = {
      equityScenario: {
        findUnique: async () => ({ id: "s1", name: "Pre-round A", baseShares: 100, note: null }),
        delete: async () => {
          throw new Error("the scenario was deleted with its rows still there");
        },
      },
      equityModelRow: { count: async () => 2 },
    } as unknown as Prisma.TransactionClient;

    await expect(deleteScenario(tx, "s1", ACTOR)).rejects.toMatchObject({
      code: "SCENARIO_NOT_EMPTY",
      status: 409,
      message: "This scenario has 2 rows. Remove its rows first.",
    });
  });

  it("deletes an empty scenario and audits it", async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const tx = {
      equityScenario: { findUnique: async () => SCENARIO, delete: remove },
      equityModelRow: { count: async () => 0 },
    } as unknown as Prisma.TransactionClient;

    await deleteScenario(tx, "s1", ACTOR);

    expect(remove).toHaveBeenCalledWith({ where: { id: "s1" } });
    expect(recordAudit).toHaveBeenCalledWith(tx, expect.objectContaining({
      action: "equity_scenario.delete",
      entityType: "EquityScenario",
      entityId: "s1",
    }));
  });
});
