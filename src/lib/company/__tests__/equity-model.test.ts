import { describe, it, expect } from "vitest";
import type { Prisma } from "@prisma/client";
import { deleteScenario, rowPercent, scenarioSummary } from "../equity-model";
import type { AuditActor } from "@/lib/audit";

const ACTOR: AuditActor = { type: "SYSTEM", label: "test" };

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
});
