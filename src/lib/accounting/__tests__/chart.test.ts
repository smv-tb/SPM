import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_CHART,
  SYSTEM_ACCOUNT_CODES,
  validateAccountCode,
} from "@/lib/accounting/chart";

describe("validateAccountCode", () => {
  it("accepts codes in the type's range", () => {
    expect(validateAccountCode("1200", "ASSET")).toBeNull();
    expect(validateAccountCode("9999", "EXPENSE")).toBeNull();
  });

  it("rejects malformed or out-of-range codes", () => {
    expect(validateAccountCode("120", "ASSET")).toMatch(/four digits/);
    expect(validateAccountCode("12a0", "ASSET")).toMatch(/four digits/);
    expect(validateAccountCode("4000", "ASSET")).toMatch(/1000–1999/);
  });
});

describe("DEFAULT_CHART", () => {
  it("has unique codes that all suit their type", () => {
    const codes = DEFAULT_CHART.map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const a of DEFAULT_CHART) expect(validateAccountCode(a.code, a.type)).toBeNull();
  });

  it("contains every system account, flagged as system", () => {
    for (const code of Object.values(SYSTEM_ACCOUNT_CODES)) {
      const account = DEFAULT_CHART.find((a) => a.code === code);
      expect(account, `system account ${code}`).toBeDefined();
      expect(account!.isSystem).toBe(true);
    }
    expect(DEFAULT_CHART.filter((a) => a.isSystem)).toHaveLength(Object.keys(SYSTEM_ACCOUNT_CODES).length);
  });

  it("matches what the migrations seed", () => {
    // The chart was seeded by the general-ledger migration; accounts added since
    // (for example 3010 Share premium) are inserted by the migration that needs them.
    const migrationsDir = path.resolve(__dirname, "../../../../prisma/migrations");
    const dirs = readdirSync(migrationsDir).filter((d) => !d.endsWith(".toml"));
    expect(dirs.some((d) => d.endsWith("_add_general_ledger")), "general ledger migration").toBe(true);
    const sql = dirs.map((d) => readFileSync(path.join(migrationsDir, d, "migration.sql"), "utf8")).join("\n");

    for (const a of DEFAULT_CHART) {
      const name = a.name.replace(/'/g, "''");
      const seeded = `('${a.code}', '${name}', '${a.type}', ${a.isSystem})`;
      const inserted = `'${a.code}', '${name}', '${a.type}', ${a.isSystem},`;
      expect(sql.includes(seeded) || sql.includes(inserted), `seed row for ${a.code}`).toBe(true);
    }
  });
});
